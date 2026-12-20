require 'socket'
require 'yaml'

module NodeCtld
  SECRET_CONFIGS = [
    '/var/secrets/nodectld-config',
    '/var/secrets/nodectld*.yml'
  ].freeze

  IMPLICIT_CONFIG = {
    db: {
      hosts: [],
      user: nil,
      pass: nil,
      name: nil,
      retry_interval: 30,
      ssl: false,
      connect_timeout: 15,
      read_timeout: 15,
      write_timeout: 15
    },

    rabbitmq: {
      hosts: [],
      vhost: '/',
      username: nil,
      password: nil
    },

    # Choose from predefined runtime configurations: standard or minimal
    #
    # Minimal mode is for nodes that do not manage VPS, nor storage, but are used
    # only for executing generic transactions, such as sending emails. Minimal
    # mode disables the kernel log parser, NFS exports, VPS and storage status
    # updates, etc.
    mode: 'standard',

    vpsadmin: {
      node_id: nil,
      node_name: nil,
      domain: 'vpsfree.cz',
      node_addr: nil, # loaded from db
      max_tx: nil, # loaded from db
      max_rx: nil, # loaded from db
      net_interfaces: [],
      queues: {
        general: {
          threads: 6,
          urgent: 6,
          start_delay: 0
        },
        storage: {
          threads: 2,
          urgent: 2,
          start_delay: 0
        },
        network: {
          threads: 1,
          urgent: 0,
          start_delay: 0
        },
        vps: {
          threads: 4,
          urgent: 4,
          start_delay: 0
        },
        zfs_send: {
          threads: 3,
          urgent: 0,
          start_delay: 90 * 60
        },
        zfs_recv: {
          threads: 3,
          urgent: 0,
          start_delay: 90 * 60
        },
        zfs_destroy: {
          threads: 1,
          urgent: 0,
          start_delay: 0
        },
        mail: {
          threads: 2,
          urgent: 2,
          start_delay: 0
        },
        dns: {
          threads: 1,
          urgent: 0,
          start_delay: 0
        },
        outage: {
          threads: 128,
          urgent: 0,
          start_delay: 0
        },
        queue: {
          threads: 256,
          urgent: 16,
          start_delay: 0
        },
        rollback: {
          threads: 6,
          urgent: 6,
          start_delay: 0
        }
      },
      queues_reservation_prune_interval: 60,
      check_interval: 1,
      status_interval: 30,
      vps_status_interval: 120,
      veth_map_interval: 3600,
      update_vps_status: true,
      type: nil, # loaded from db
      transaction_public_key: '/etc/vpsadmin/transaction.key'
    },

    bin: {
      cat: 'cat',
      df: 'df',
      rm: 'rm',
      mv: 'mv',
      cp: 'cp',
      mkdir: 'mkdir',
      rmdir: 'rmdir',
      chmod: 'chmod',
      tar: 'tar',
      scp: 'scp',
      rdiff_backup: 'rdiff-backup',
      rsync: 'rsync',
      iptables: 'iptables',
      ip6tables: 'ip6tables',
      git: 'git',
      zfs: 'zfs',
      mount: 'mount',
      umount: 'umount',
      uptime: 'uptime',
      uname: 'uname',
      hostname: 'hostname',
      ssh_keygen: 'ssh-keygen',
      exportfs: 'exportfs',
      tc: 'tc'
    },

    node: {
      pubkey: {
        types: %w[rsa dsa],
        path: '/etc/ssh/ssh_host_%{type}_key.pub'
      },
      known_hosts: '/root/.ssh/known_hosts',
      cpu_usage_measure_delay: 5
    },

    shaper: {
      enable: true
    },

    traffic_accounting: {
      enable: true,
      update_interval: 10,
      log_interval: 60,
      batch_size: 50
    },

    storage: {
      update_status: true,
      status_interval: 120,
      update_interval: 90,
      batch_size: 50,
      pool_status: true,
      pool_interval: 60
    },

    zfs: {
      send: {
        compressed: true
      }
    },

    mailer: {
      smtp_server: 'localhost',
      smtp_port: 25,
      smtp_open_timeout: 15,
      smtp_read_timeout: 60
    },

    console: {
      enable: true,
      host: 'localhost',
      port: 8081,
      session_timeout: 60
    },

    kernel_log: {
      enable: true
    },

    oom_reports: {
      enable: true,
      exclude_vps_ids: [],
      submit_interval: 60
    },

    exports: {
      enable: true,
      parallel_start: 4,
      start_delay: 5
    },

    route_check: {
      default_timeout: 300
    },

    mbuffer: {
      send: {
        command: 'mbuffer',
        block_size: '1M',
        buffer_size: '256M',
        timeout: 90 * 60
      },
      receive: {
        command: 'mbuffer',
        block_size: '1M',
        buffer_size: '128M',
        start_writing_at: 60,
        timeout: 90 * 60
      }
    },

    exporter: {
      enable: true,
      metrics_dir: '/run/metrics',
      interval: 60
    },

    osctl_exporter: {
      enable: true,
      url: 'http://localhost:9101/metrics',
      interval: 120,
      batch_size: 50
    },

    vps_post_start: {
      after_uptime: 1 * 60 * 60,
      default_schedule_delay: 15
    },

    vps_ssh_host_keys: {
      enable: true,
      update_vps_delay: 1,
      update_all_interval: 24 * 60 * 60
    },

    vps_os_release: {
      enable: true,
      update_vps_delay: 1
    },

    export_mounts: {
      enable: true,
      update_vps_delay: 1,
      update_all_interval: 6 * 60 * 60
    },

    dataset_expander: {
      enable: true,
      min_avail_bytes: 512 * 1024 * 1024,
      min_avail_percent: 1,
      min_pool_avail_bytes: 20 * 1024 * 1024 * 1024,
      min_pool_avail_percent: 5,
      min_expand_bytes: 20 * 1024 * 1024 * 1024,
      min_expand_percent: 10
    },

    rpc_client: {
      debug: false,
      soft_timeout: 15,
      hard_timeout: 60
    },

    dns_server: {
      bind_workdir: '/var/named',
      config_root: '/var/named/vpsadmin/named.conf',
      zone_template: '/var/named/vpsadmin/%{type}/%{name}zone',
      db_template: '/var/named/vpsadmin/db/%{name}json',
      statistics_url: 'http://localhost:8053/xml/v3',
      status_interval: 60,
      transfer_log_cursor_file: '/var/lib/nodectld/dns-transfer-log.cursor',
      transfer_log_command: 'journalctl',
      transfer_log_identifiers: ['named'],
      transfer_log_unit: nil
    }
  }.freeze

  class AppConfig
    attr_reader :file

    def initialize(file)
      @file = file
      @on_update = {}
      @mutex = Mutex.new
    end

    def load(db = true)
      begin
        tmp = load_yaml(File.read(@file))
      rescue ArgumentError => e
        warn "Error loading config: #{e.message}"
        return false
      end

      unless tmp
        warn 'Using implicit config, some specific settings ' \
             '(database, server id) are missing, may not work properly'
        @cfg = IMPLICIT_CONFIG
        return true
      end

      candidate = merge(IMPLICIT_CONFIG, tmp)

      SECRET_CONFIGS.each do |pattern|
        Dir.glob(pattern).each do |secret_cfg|
          begin
            tmp = load_yaml(File.read(secret_cfg))
          rescue ArgumentError => e
            warn "Error loading secret config #{secret_cfg.inspect}: #{e.message}"
            return false
          end

          candidate = merge(candidate, tmp)
        end
      end

      case candidate[:mode]
      when 'standard'
        # pass
      when 'minimal'
        candidate = merge(candidate, {
                       vpsadmin: {
                         update_vps_status: false
                       },
                       storage: {
                         update_status: false
                       },
                       shaper: { enable: false },
                       traffic_accounting: { enable: false },
                       kernel_log: { enable: false },
                       oom_reports: { enable: false },
                       exports: { enable: false },
                       osctl_exporter: { enable: false },
                       vps_ssh_host_keys: { enable: false },
                       vps_os_release: { enable: false },
                       export_mounts: { enable: false },
                       dataset_expander: { enable: false },
                       console: { enable: false }
                     })
      else
        warn "Unsupported runtime mode '#{candidate[:mode]}'"
        return false
      end

      if candidate[:vpsadmin][:node_name].nil?
        host_parts = Socket.gethostname.split('.')

        candidate[:vpsadmin][:node_name] = host_parts[0..1].join('.') if host_parts.length > 2
      end

      @cfg = candidate
      load_db_settings if db

      true
    end

    def load_db_settings
      cfg =
        RpcClient.run(&:get_node_config)

      if cfg.nil?
        warn 'Node is not registered!'
        return
      end

      @cfg[:vpsadmin][:type] = cfg['role'].to_sym
      @cfg[:vpsadmin][:node_addr] = cfg['ip_addr']
      @cfg[:vpsadmin][:max_tx] = cfg['max_tx']
      @cfg[:vpsadmin][:max_rx] = cfg['max_rx']

      nil
    end

    def reload
      loaded = sync do
        load
      end

      call_on_update if loaded
      loaded
    end

    def get(*args)
      val = nil

      sync do
        args.each do |k|
          val = if val
                  val[k]
                else
                  @cfg[k]
                end
        end

        if block_given?
          yield(args.empty? ? @cfg : val)
          return

        elsif args.empty?
          val = @cfg
        end
      end

      val
    end

    # Watchdog status must remain responsive while reload holds the config lock.
    def try_db_config
      return unless @mutex.try_lock

      begin
        @cfg && @cfg[:db]
      ensure
        @mutex.unlock
      end
    end

    def minimal?
      sync { @cfg[:mode] == 'minimal' }
    end

    def patch(what)
      changes = symbolize_keys(what)
      validate_zfs_send_config(changes)

      sync do
        @cfg = merge(@cfg, changes)
      end

      call_on_update
    end

    def merge(src, override)
      src.merge(override) do |k, old_v, new_v|
        if old_v.instance_of?(Hash)
          next new_v if k == :handlers

          merge(old_v, new_v)
        else
          new_v
        end
      end
    end

    def load_yaml(v)
      cfg = YAML.safe_load(v, permitted_classes: [Symbol], symbolize_names: true)
      validate_zfs_send_config(cfg)
      cfg
    end

    def symbolize_keys(value)
      case value
      when Hash
        value.each_with_object({}) do |(k, v), acc|
          key = k.respond_to?(:to_sym) ? k.to_sym : k
          acc[key] = symbolize_keys(v)
        end
      when Array
        value.map { |v| symbolize_keys(v) }
      else
        value
      end
    end

    def on_update(name, &block)
      @on_update[name] = block
    end

    def unregister_update(name)
      @on_update.delete(name)
    end

    def sync(&)
      @mutex.synchronize(&)
    end

    protected

    def validate_zfs_send_config(cfg)
      return unless cfg.is_a?(Hash) && cfg.has_key?(:zfs)

      zfs = cfg[:zfs]
      raise ArgumentError, 'zfs must be a mapping' unless zfs.is_a?(Hash)
      return unless zfs.has_key?(:send)

      send = zfs[:send]
      raise ArgumentError, 'zfs.send must be a mapping' unless send.is_a?(Hash)
      return unless send.has_key?(:compressed)
      return if [true, false].include?(send[:compressed])

      raise ArgumentError, 'zfs.send.compressed must be a boolean'
    end

    def call_on_update
      @on_update.each_value(&:call)
    end
  end
end
