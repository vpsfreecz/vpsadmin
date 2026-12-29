require 'digest'
require 'time'
require_relative 'base'

module VpsAdmin::Supervisor
  class Node::Rpc < Node::Base
    def start
      exchange = channel.direct(exchange_name)
      queue = channel.queue(
        queue_name('rpc'),
        durable: true,
        arguments: { 'x-queue-type' => 'quorum' }
      )

      queue.bind(exchange, routing_key: 'rpc')

      queue.subscribe(manual_ack: true) do |delivery_info, properties, payload|
        request = Request.new(@channel, exchange, delivery_info, properties, node)
        request.process(payload)
      end
    end

    class Request
      def initialize(channel, exchange, delivery_info, properties, node)
        @channel = channel
        @exchange = exchange
        @delivery_info = delivery_info
        @properties = properties
        @node = node
      end

      def process(payload)
        begin
          req = JSON.parse(payload)
        rescue StandardError
          send_error('Unable to parse request as json')
          raise
        end

        handler = Handler.new(@node)
        cmd = req['command']

        unless Handler::COMMANDS.include?(cmd)
          send_error("Command #{cmd.inspect} not found")
          return
        end

        begin
          response = handler.public_send(
            cmd,
            *req.fetch('args', []),
            **symbolize_hash_keys(req.fetch('kwargs', {}))
          )
        rescue ActiveRecord::AdapterError => e
          send_error("#{e.class}: #{e.message}", retry: true)
          raise
        rescue StandardError => e
          send_error("#{e.class}: #{e.message}")
          raise
        else
          send_response(response)
        end

        nil
      end

      protected

      def send_response(response)
        reply({ status: true, response: })
      end

      def send_error(message, retry: false)
        reply({ status: false, message:, retry: })
      end

      def reply(payload)
        @channel.ack(@delivery_info.delivery_tag)

        begin
          @exchange.publish(
            payload.to_json,
            persistent: true,
            content_type: 'application/json',
            routing_key: @properties.reply_to,
            correlation_id: @properties.correlation_id
          )
        rescue Bunny::ConnectionClosedError
          warn 'Node::Rpc#reply: connection closed, retry in 5s'
          sleep(5)
          retry
        end
      end

      def symbolize_hash_keys(hash)
        hash.transform_keys(&:to_sym)
      end
    end

    class Handler
      COMMANDS = %w[
        get_node_config
        list_pools
        list_pool_dataset_properties
        list_vps_status_check
        list_vps_network_interfaces
        find_vps_network_interface
        list_running_vps_ids
        list_vps_user_namespace_maps
        list_exports
        create_incident_report
        authenticate_console_session
      ].freeze

      def initialize(node)
        @node = node
      end

      # Node-bound write endpoint. Report content cannot attest its provenance.
      def create_incident_report(request_token:, vps_id:, subject:, text:, detected_at:,
                                 codename: nil, cpu_limit: nil, vps_action: 'none', filed_by_id: nil)
        unless request_token.is_a?(String) && request_token.match?(/\A[a-zA-Z0-9_-]{16,128}\z/) &&
               vps_id.is_a?(Integer) && vps_id > 0 && subject.is_a?(String) && subject.length.between?(1, 255) &&
               text.is_a?(String) && !text.strip.empty? && (codename.nil? || (codename.is_a?(String) && codename.length <= 100)) &&
               (cpu_limit.nil? || (cpu_limit.is_a?(Integer) && cpu_limit.between?(1, 2_147_483_647))) &&
               ::IncidentReport.vps_actions.has_key?(vps_action) &&
               (filed_by_id.nil? || (filed_by_id.is_a?(Integer) && filed_by_id > 0)) && detected_at.is_a?(String)
          raise ArgumentError, 'Invalid incident report request'
        end

        detected = Time.at(Time.iso8601(detected_at).to_i).utc
        admin = ::User.find_by(id: filed_by_id) if filed_by_id
        raise ArgumentError, 'Invalid incident report administrator' if filed_by_id && admin&.role != :admin

        vps = ::Vps.find_by!(id: vps_id, node_id: @node.id)
        key = Digest::SHA256.hexdigest(['node_incident_report', @node.id, request_token].join(':'))
        facts = { vps_id:, subject:, text:, detected_at: detected, codename:, cpu_limit:, vps_action:, filed_by_id: }
        incident = nil
        ::IncidentEscalation.serialized(vps, requires_new: true) do
          raise ArgumentError, 'VPS no longer belongs to this node' unless vps.node_id == @node.id

          incident = ::IncidentReport.lock.find_by(source_key: key)
          if incident
            unless facts.all? { |field, value| incident.public_send(field) == value } &&
                   incident.source_kind == 'node_incident_report' && incident.source_node_id == @node.id
              raise ArgumentError, 'Incident request token was reused with different report facts'
            end
          else
            incident = ::IncidentReport.create!(**facts, user: vps.user,
                                                         source_key: key, source_kind: 'node_incident_report', source_node_id: @node.id)
            chain, = ::TransactionChains::IncidentReport::New.fire(incident)
            incident.update!(notification_chain_id: chain&.id, notification_processed_at: Time.now.utc)
          end
        end
        { id: incident.id }
      end

      def get_node_config
        node = ::Node
               .select('name, role, ip_addr, max_tx, max_rx')
               .where(id: @node.id).take
        return if node.nil?

        {
          role: node.role,
          ip_addr: node.ip_addr,
          max_tx: node.max_tx,
          max_rx: node.max_rx
        }
      end

      def list_pools
        ::Pool.where(node: @node).map do |pool|
          {
            id: pool.id,
            name: pool.filesystem.split('/').first,
            filesystem: pool.filesystem,
            role: pool.role,
            refquota_check: pool.refquota_check
          }
        end
      end

      # @param pool_id [Integer]
      # @param properties [Array<String>]
      # @return [Array<Hash>]
      def list_pool_dataset_properties(pool_id, properties)
        ::DatasetInPool
          .select(
            'dataset_in_pools.id,
            dataset_in_pools.dataset_id,
            datasets.full_name,
            datasets.vps_id,
            dataset_properties.name AS property_name,
            dataset_properties.id AS property_id'
          )
          .joins(:dataset, :dataset_properties, :pool)
          .where(
            dataset_in_pools: {
              pool_id:,
              confirmed: ::DatasetInPool.confirmed(:confirmed)
            },
            pools: {
              node_id: @node.id
            },
            dataset_properties: {
              name: properties
            }
          ).map do |dip|
            {
              dataset_in_pool_id: dip.id,
              dataset_id: dip.dataset_id,
              dataset_name: dip.full_name,
              property_id: dip.property_id,
              property_name: dip.property_name,
              vps_id: dip.vps_id
            }
          end
      end

      def list_vps_status_check
        # Shared by status polling and explicit script-hook updates. Retained
        # VPSes can run without revival and need observation and current hooks.
        ::Vps
          .where(
            node: @node,
            object_state: %w[active suspended soft_delete],
            confirmed: ::Vps.confirmed(:confirmed)
          ).left_outer_joins(dataset_in_pool: :pool)
          .select(
            'vpses.id, vpses.object_state, vpses.manage_hostname, vpses.autostart_enable, ' \
            'pools.filesystem AS pool_fs'
          )
          .filter_map do |vps|
            pool_fs = vps[:pool_fs]

            unless pool_fs
              warn(
                "Node::Rpc#list_vps_status_check: skipping VPS #{vps.id} " \
                "on node #{@node.id}, missing dataset_in_pool/pool"
              )
              next
            end

            {
              id: vps.id,
              read_hostname: !vps.soft_delete? && !vps.manage_hostname,
              autostart_enable: vps.autostart_enable,
              pool_fs:
            }
          end
      end

      def list_vps_network_interfaces
        ::NetworkInterface
          .select(
            'network_interfaces.id,
            network_interfaces.name,
            vpses.id AS vps_id,
            vpses.user_id AS user_id,
            network_interface_monitors.bytes_in_readout,
            network_interface_monitors.bytes_out_readout,
            network_interface_monitors.packets_in_readout,
            network_interface_monitors.packets_out_readout'
          )
          .joins(:vps)
          .joins('LEFT JOIN network_interface_monitors ON network_interface_monitors.network_interface_id = network_interfaces.id')
          .where(
            vpses: {
              node_id: @node.id,
              object_state: 'active'
            }
          ).map do |netif|
          {
            id: netif.id,
            name: netif.name,
            vps_id: netif.vps_id,
            user_id: netif.user_id,
            bytes_in_readout: netif.bytes_in_readout,
            bytes_out_readout: netif.bytes_out_readout,
            packets_in_readout: netif.bytes_in_readout,
            packets_out_readout: netif.bytes_out_readout
          }
        end
      end

      def find_vps_network_interface(vps_id, vps_name)
        netif =
          ::NetworkInterface
          .select(
            'network_interfaces.id,
              network_interfaces.name,
              vpses.id AS vps_id,
              vpses.user_id AS user_id,
              network_interface_monitors.bytes_in_readout,
              network_interface_monitors.bytes_out_readout,
              network_interface_monitors.packets_in_readout,
              network_interface_monitors.packets_out_readout'
          )
          .joins(:vps)
          .joins('LEFT JOIN network_interface_monitors ON network_interface_monitors.network_interface_id = network_interfaces.id')
          .where(
            vps_id:,
            name: vps_name,
            vpses: { node_id: @node.id }
          ).take

        return if netif.nil?

        {
          id: netif.id,
          name: netif.name,
          vps_id: netif.vps_id,
          user_id: netif.user_id,
          bytes_in_readout: netif.bytes_in_readout,
          bytes_out_readout: netif.bytes_out_readout,
          packets_in_readout: netif.bytes_in_readout,
          packets_out_readout: netif.bytes_out_readout
        }
      end

      def list_running_vps_ids
        ::Vps.select('vpses.id').joins(:vps_current_status).where(
          vpses: { node_id: @node.id, object_state: 'active' },
          vps_current_statuses: { is_running: true }
        ).map(&:id)
      end

      def list_vps_user_namespace_maps(pool_id, limit:, from_id: nil)
        q = ::Vps
            .joins(:dataset_in_pool)
            .includes(user_namespace_map: :user_namespace_map_entries)
            .where(
              object_state: %w[active suspended soft_delete],
              confirmed: ::Vps.confirmed(:confirmed),
              node: @node,
              dataset_in_pools: { pool_id: }
            )
            .limit(limit)

        q = q.where('vpses.id > ?', from_id) if from_id

        q.filter_map do |vps|
          user_namespace_map = vps.user_namespace_map

          unless user_namespace_map
            warn(
              "Node::Rpc#list_vps_user_namespace_maps: skipping VPS #{vps.id} " \
              "on node #{@node.id}, missing user_namespace_map"
            )
            next
          end

          {
            vps_id: vps.id,
            map_name: vps.user_namespace_map_id.to_s,
            uidmap: user_namespace_map.build_map(:uid),
            gidmap: user_namespace_map.build_map(:gid)
          }
        end
      end

      # @param from_id [Integer, nil]
      # @param limit [Integer]
      # @return [Array<Hash>]
      def list_exports(limit:, from_id: nil)
        q = ::Export
            .joins(dataset_in_pool: %i[pool dataset])
            .left_outer_joins(:snapshot_in_pool_clone, :uuid)
            .select(
              'exports.id,
              exports.path,
              exports.threads,
              exports.enabled,
              pools.filesystem AS pool_fs,
              datasets.full_name AS dataset_name,
              snapshot_in_pool_clones.name AS clone_name,
              uuids.uuid AS fsid'
            )
            .preload(:host_ip_addresses, export_hosts: :ip_address)
            .where(
              pools: { node_id: @node.id }
            )
            .limit(limit)

        q = q.where('exports.id > ?', from_id) if from_id

        q.filter_map do |ex|
          pool_fs = ex[:pool_fs]
          dataset_name = ex[:dataset_name]
          fsid = ex[:fsid]
          host_ip_address = ex.host_ip_addresses.first

          unless pool_fs && dataset_name && fsid && host_ip_address
            warn(
              "Node::Rpc#list_exports: skipping export #{ex.id} " \
              "on node #{@node.id}, incomplete related rows"
            )
            next
          end

          {
            id: ex.id,
            pool_fs:,
            dataset_name:,
            clone_name: ex[:clone_name],
            path: ex.path,
            threads: ex.threads,
            enabled: ex.enabled,
            ip_address: host_ip_address.ip_addr,
            hosts: ex.export_hosts.filter_map do |host|
              host_ip_address = host.ip_address

              unless host_ip_address
                warn(
                  "Node::Rpc#list_exports: skipping export host #{host.id} " \
                  "of export #{ex.id} on node #{@node.id}, missing ip_address"
                )
                next
              end

              {
                ip_address: host_ip_address.ip_addr,
                prefix: host_ip_address.prefix,
                fsid:,
                rw: host.rw,
                sync: host.sync,
                subtree_check: host.subtree_check,
                root_squash: host.root_squash
              }
            end
          }
        end
      end

      # @param token [String]
      # @return [Integer, nil] VPS id
      def authenticate_console_session(token)
        console = ::VpsConsole
                  .select('vps_id')
                  .joins(:user, :vps)
                  .where(token:, vpses: { node_id: @node.id })
                  .where('expiration > ?', Time.now)
                  .where(
                    'users.level >= ? OR (users.object_state = ? AND vpses.object_state = ?)',
                    90,
                    ::User.object_states[:active],
                    ::Vps.object_states[:active]
                  )
                  .take

        console && console.vps_id
      end
    end
  end
end
