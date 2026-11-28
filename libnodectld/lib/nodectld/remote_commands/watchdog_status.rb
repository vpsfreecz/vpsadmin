module NodeCtld::RemoteCommands
  class WatchdogStatus < Base
    handle :watchdog_status

    def exec
      {
        ret: :ok,
        output: @daemon.watchdog_status(verify_key: @verify_watchdog)
      }
    end
  end
end
