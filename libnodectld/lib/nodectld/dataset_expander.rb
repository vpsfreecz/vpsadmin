require 'libosctl'
require 'yaml'

module NodeCtld
  class DatasetExpander
    include OsCtl::Lib::Utils::Log
    include OsCtl::Lib::Utils::System
    include OsCtl::Lib::Utils::Humanize

    Event = Struct.new(
      :dataset,
      :original_refquota,
      :new_refquota,
      :added_space,
      :time
    )

    def initialize
      @channel = NodeBunny.create_channel
      @exchange = @channel.direct(NodeBunny.exchange_name)
      @submit_queue = OsCtl::Lib::Queue.new
    end

    def enable?
      $CFG.get(:dataset_expander, :enable)
    end

    def start
      @submitter = Thread.new { run_submitter }
      nil
    end

    def stop
      @submit_queue << :stop
      @submitter.join
      nil
    end

    # @param pool [StorageStatus::Pool]
    # @param root_budgets [Hash<String, Integer, nil>] remaining headroom by root for this pass
    def check(pool, root_budgets: {})
      return if !enable? || pool.role != 'hypervisor' || !pool.refquota_check || pool.datasets.empty?

      min_avail_bytes = $CFG.get(:dataset_expander, :min_avail_bytes)
      min_avail_pct = $CFG.get(:dataset_expander, :min_avail_percent)
      managed_budget = expansion_budget(pool.used_bytes, pool.available_bytes)
      if managed_budget.nil?
        log(
          :warn,
          "Skipping dataset auto-expansion on #{pool.fs}, pool space metrics are unavailable"
        )
        return
      end

      pool.datasets.each_value do |ds|
        next unless ds.properties.has_key?('available')

        avail_bytes = ds.properties['available'].value
        next if avail_bytes.nil? # non-existent datasets found only in db

        refquota_bytes = ds.properties['refquota'].value
        next if refquota_bytes == 0 # no refquota is set, this should never happen

        next unless avail_bytes < min_avail_bytes \
                    || ((avail_bytes.to_f / refquota_bytes) * 100) < min_avail_pct

        add_bytes = expansion_size(refquota_bytes)
        next if add_bytes > managed_budget

        root_budget = root_budgets.fetch(pool.name) do
          root_budgets[pool.name] = backing_pool_budget(pool, managed_budget)
        end
        break if root_budget.nil?
        next if add_bytes > root_budget

        next unless expand_dataset(ds, refquota_bytes:, add_bytes:)

        pool.used_bytes += add_bytes
        pool.available_bytes -= add_bytes
        managed_budget -= add_bytes
        root_budgets[pool.name] -= add_bytes
      end
    end

    def log_type
      'dataset-expander'
    end

    protected

    def backing_pool_budget(pool, managed_budget)
      return managed_budget if pool.name == pool.fs

      reader = OsCtl::Lib::Zfs::PropertyReader.new
      root = reader.read([pool.name], StorageStatus::POOL_SPACE_PROPERTIES)[pool.name]
      return if root.nil?

      expansion_budget(*StorageStatus.parse_pool_space(root.properties))
    rescue SystemCommandFailed => e
      log(:warn, "Failed to get status of pool #{pool.name}: #{e.output}")
      nil
    end

    def expansion_budget(used_bytes, available_bytes)
      return if used_bytes.nil? || available_bytes.nil?

      min_bytes = $CFG.get(:dataset_expander, :min_pool_avail_bytes)
      min_pct = $CFG.get(:dataset_expander, :min_pool_avail_percent)
      reserve = [min_bytes, ((min_pct / 100.0) * (used_bytes + available_bytes)).round].max

      available_bytes - reserve
    end

    def run_submitter
      loop do
        event = @submit_queue.pop
        return if event == :stop

        NodeBunny.publish_wait(
          @exchange,
          {
            dataset_id: event.dataset.id,
            original_refquota: event.original_refquota,
            new_refquota: event.new_refquota,
            added_space: event.added_space,
            time: event.time.to_i
          }.to_json,
          persistent: true,
          content_type: 'application/json',
          routing_key: 'dataset_expansions'
        )
      end
    end

    # @param ds [StorageStatus::Dataset]
    def expand_dataset(ds, refquota_bytes:, add_bytes:)
      t = Time.now
      new_refquota_bytes = refquota_bytes + add_bytes

      log(
        :info,
        "Expanding #{ds.name} #{humanize_data(refquota_bytes)} -> " \
        "#{humanize_data(new_refquota_bytes)} (+#{humanize_data(add_bytes)})"
      )

      rs = zfs(:set, "refquota=#{new_refquota_bytes}", ds.name, valid_rcs: :all)

      if rs.error?
        log(:warn, "Failed to expand #{ds.name}, exit status #{rs.exitstatus}: #{rs.output}")
        return false
      end

      ds.properties.fetch('refquota').value = new_refquota_bytes

      @submit_queue << Event.new(
        dataset: ds,
        original_refquota: (refquota_bytes / 1024.0 / 1024).round,
        new_refquota: (new_refquota_bytes / 1024.0 / 1024.0).round,
        added_space: (add_bytes / 1024.0 / 1024).round,
        time: t
      )
      true
    end

    def expansion_size(refquota_bytes)
      min_add_bytes = $CFG.get(:dataset_expander, :min_expand_bytes)
      min_add_pct = $CFG.get(:dataset_expander, :min_expand_percent)

      [
        min_add_bytes,
        ((min_add_pct / 100.0) * refquota_bytes).round
      ].max
    end
  end
end
