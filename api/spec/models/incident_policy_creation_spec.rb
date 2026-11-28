require 'spec_helper'

RSpec.describe IncidentReport do
  let(:vps) { build_standalone_vps_fixture.fetch(:vps) }
  let(:now) { Time.now.utc.change(usec: 0) }

  around do |example|
    unlock_transaction_signer!
    with_current_context(user: SpecSeed.admin) { travel_to(now) { example.run } }
  end

  def configure_rules(mode: 'observe', &block)
    declarations = IncidentEscalation::Configuration.new
    declarations.instance_eval(&block)
    stub_const('IncidentEscalation::RULES', declarations.rules.sort.to_h.freeze)
    declarations.rules.each_value do |rule|
      SysConfig.create!(category: rule.category, name: 'mode', value: mode, data_type: 'String')
    end
  end

  def ordinary(**values)
    described_class.new(user: vps.user, vps:, codename: 'abuse', subject: 'Imported report',
                        text: 'Private source details', detected_at: now, **values)
  end

  it 'records both qualified memory-pressure sources once under the original policy' do
    install_incident_policy_fixture
    [%w[oomd node_vps_event restart], %w[oomd node_vps_event stop],
     %w[rtnl_latency node_oomd_evidence none]].each_with_index do |(codename, kind, action), index|
      report = ordinary(codename:, source_kind: kind, source_action: action,
                        source_node_id: vps.node_id, source_key: "memory-pressure-#{index}").tap(&:save!)
      expect(report.incident_policy_evaluations.sole).to have_attributes(policy_key: 'oomd', matched: true)
      report.save!
      expect(report.incident_policy_evaluations.count).to eq(1)
    end
    manual = ordinary(codename: 'rtnl_latency').tap(&:save!)
    expect(manual.incident_policy_evaluations.sole.matched).to be(false)
    expect(IncidentEscalation.new(vps, policy_key: 'oomd', now:).counts).to eq([3, 3])
    expect(vps.vps_incident_actions).to be_empty
  end

  it 'retains retired memberships and both settings without backfilling the surviving policy' do
    install_incident_policy_fixture
    combined = IncidentEscalation.rule('oomd')
    previous = combined.dup
    previous.selector = ->(ctx) { ctx.report[:codename] == 'oomd' }
    retired = IncidentEscalation::RuleBuilder.new(:rtnl_latency)
    retired.labels en: 'Retired RTNL policy'
    retired.limits warning: 3, stop: 10
    retired.applies_if { |ctx| ctx.report[:codename] == 'rtnl_latency' }
    stub_const('IncidentEscalation::RULES', { 'oomd' => previous.freeze, 'rtnl_latency' => retired.build }.freeze)
    SysConfig.find_by!(category: 'incident_policy_oomd', name: 'warning_limit').update!(value: 4)
    SysConfig.create!(category: 'incident_policy_rtnl_latency', name: 'mode', value: 'observe', data_type: 'String')
    SysConfig.create!(category: 'incident_policy_rtnl_latency', name: 'warning_limit', value: 2, data_type: 'Integer')
    vps.vps_incident_policies.create!(policy_key: 'oomd', warning_limit_override: 2, stop_limit_override: 8)
    vps.vps_incident_policies.create!(policy_key: 'rtnl_latency', warning_limit_override: 1, stop_limit_override: 3)
    vps.update!(incident_enforcement_enabled: false)
    old = [ordinary(codename: 'oomd', detected_at: now - 2).tap(&:save!),
           ordinary(codename: 'rtnl_latency', detected_at: now - 1).tap(&:save!)]
    saved = IncidentPolicyEvaluation.where(incident_report: old).order(:id).map(&:attributes)
    settings = SysConfig.where(category: %w[incident_policy_oomd incident_policy_rtnl_latency]).order(:id).map(&:attributes)
    overrides = vps.vps_incident_policies.order(:policy_key).pluck(:policy_key, :warning_limit_override, :stop_limit_override)
    stub_const('IncidentEscalation::RULES', { 'oomd' => combined }.freeze)

    report = nil
    expect do
      report = ordinary(codename: 'rtnl_latency', source_kind: 'node_oomd_evidence', source_action: 'none',
                        source_node_id: vps.node_id, source_key: 'new-combined-report').tap(&:save!)
      old.each(&:save!)
      report.save!
    end.not_to(change { [VpsIncidentAction.count, described_class.where(source_kind: 'incident_policy_notice').count] })
    expect(report.incident_policy_evaluations.sole).to have_attributes(policy_key: 'oomd', matched: true)
    expect(IncidentEscalation.new(vps, policy_key: 'oomd', now:).counts).to eq([2, 2])
    expect(IncidentPolicyEvaluation.where(incident_report: old).order(:id).map(&:attributes)).to eq(saved)
    expect(SysConfig.where(category: %w[incident_policy_oomd incident_policy_rtnl_latency]).order(:id).map(&:attributes)).to eq(settings)
    expect(vps.vps_incident_policies.order(:policy_key).pluck(:policy_key, :warning_limit_override, :stop_limit_override)).to eq(overrides)
    expect(vps.reload.incident_enforcement_enabled).to be(false)
    expect(IncidentEscalation.rule('oomd').category).to eq('incident_policy_oomd')
    expect { IncidentEscalation.rule('rtnl_latency') }.to raise_error(ArgumentError)
  end

  it 'has no policies without declarations and never invents a builtin OOM policy' do
    expect(IncidentEscalation::RULES).to be_empty
    report = ordinary(codename: 'oomd').tap(&:save!)
    expect(report.incident_policy_evaluations).to be_empty
    expect(VpsIncidentSummary.policy_rows([vps]).fetch(vps.id)).to eq([])
  end

  it 'evaluates two config-only non-OOM policies on save with a frozen plain context and no dry-run effects' do
    contexts = []
    configure_rules do
      rule :z_text do
        labels en: 'Text policy'
        limits warning: 3, stop: 9
        applies_if do |ctx|
          contexts << ctx
          ctx.report[:text].include?('Private')
        end
      end
      rule :a_category do
        labels en: 'Category policy'
        limits warning: 2, stop: 4
        applies_if do |ctx|
          contexts << ctx
          ctx.report[:codename] == 'abuse'
        end
      end
    end
    report = ordinary(filed_by: SpecSeed.admin)
    expect(contexts).to be_empty
    expect(report.incident_policy_evaluations).to be_empty
    report.save!
    expect(contexts.map(&:policy_key)).to eq(%w[a_category z_text])
    expect(contexts.map(&:count_30d)).to eq([0, 0])
    ctx = contexts.first
    expect(ctx.report).to include(id: report.id, codename: 'abuse', text: 'Private source details',
                                  user_id: vps.user_id, vps_id: vps.id, filed_by_id: SpecSeed.admin.id)
    expect(ctx.source).to eq(kind: nil, key: nil, node_id: nil, action: nil)
    expect { ctx.report[:text].replace('changed') }.to raise_error(FrozenError)
    expect { ctx.source[:key] = 'forged' }.to raise_error(FrozenError)
    expect(report.incident_policy_evaluations.map(&:matched)).to eq([true, true])
    expect(report.incident_policy_evaluations.map { |e| e.snapshot['context']['count_30d'] }).to eq([1, 1])
    expect(report.incident_policy_evaluations.to_json).not_to include('Private source details')
    report.update!(text: 'Changed source')
    VpsIncidentSummary.load([vps])
    IncidentEscalation.process!(vps)
    expect(contexts.size).to eq(2)
    expect(report.incident_policy_evaluations.map(&:matched)).to eq([true, true])
  end

  it 'rolls report, all memberships and prepared actions back together and evaluates a retried save once' do
    calls = 0
    configure_rules(mode: 'notify') do
      rule :generic do
        labels en: 'Generic'
        limits warning: 1, stop: 2
        applies_if do |_ctx|
          calls += 1
          true
        end
      end
    end
    report = ordinary
    initial = [described_class.count, IncidentPolicyEvaluation.count, VpsIncidentAction.count]
    expect do
      described_class.transaction(requires_new: true) do
        report.save!
        expect(report.incident_policy_evaluations.sole.matched).to be(true)
        expect(vps.vps_incident_actions.sole.kind).to eq('warning')
        raise 'roll back ordinary creation'
      end
    end.to raise_error('roll back ordinary creation')
    expect([described_class.count, IncidentPolicyEvaluation.count, VpsIncidentAction.count]).to eq(initial)
    report.save!
    expect(calls).to eq(2)
    expect(report.incident_policy_evaluations.count).to eq(1)
    expect(vps.vps_incident_actions.count).to eq(1)
    report.reload.save!
    expect(calls).to eq(2)
  end

  it 'retains explicit Stop or Suspend membership without preparing a duplicate automatic effect' do
    configure_rules(mode: 'enforce') do
      rule :any_report do
        labels en: 'Any report'
        limits warning: 1, stop: 1
      end
    end
    %w[stop suspend].each do |action|
      report = ordinary(vps_action: action).tap(&:save!)
      expect(report.incident_policy_evaluations.sole).to have_attributes(matched: true, state: 'recorded')
      expect(report.incident_policy_evaluations.sole.snapshot['decision']).to eq('none')
    end
    expect(vps.vps_incident_actions).to be_empty
    expect(IncidentEscalation.new(vps, policy_key: 'any_report').counts).to eq([2, 2])
  end

  it 'does not invoke selectors for predecessor ownership or policy notices' do
    calls = 0
    configure_rules do
      rule :generic do
        labels en: 'Generic'
        limits warning: 1, stop: 2
        applies_if do |_ctx|
          calls += 1
          true
        end
      end
    end
    vps.update_columns(incident_accounting_since: now)
    old = ordinary(detected_at: now - 1).tap(&:save!)
    foreign = ordinary(user: SpecSeed.other_user).tap(&:save!)
    notice = ordinary(source_kind: 'incident_policy_notice').tap(&:save!)
    expect([old, foreign].map { |r| r.incident_policy_evaluations.sole.matched }).to eq([false, false])
    expect(notice.incident_policy_evaluations).to be_empty
    expect(calls).to eq(0)
  end
end
