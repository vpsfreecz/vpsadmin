require_relative 'confirmable'

class ClusterResourceUse < ApplicationRecord
  include ActiveSupport::NumberHelper
  include Confirmable

  DEFAULT_RESOURCE_LABELS = {
    'memory' => ['Memory'],
    'diskspace' => ['Disk space'],
    'ipv4' => ['IPv4', 'IPv4 address'],
    'ipv4_private' => ['IPv4 private', 'Private IPv4 address'],
    'ipv6' => ['IPv6', 'IPv6 address']
  }.freeze
  private_constant :DEFAULT_RESOURCE_LABELS

  belongs_to :user_cluster_resource

  enum :admin_lock_type, %i[no_lock absolute not_less not_more]

  validate :check_allocation

  attr_accessor :resource_transfer, :admin_override, :attr_changes, :allocation_read_lock

  def self.for_obj(obj)
    where(
      class_name: obj.class.name,
      table_name: obj.class.table_name,
      row_id: obj.id
    )
  end

  def updating?
    %w[confirmed confirm_destroy].include?(confirmed.to_s)
  end

  protected

  def check_allocation
    self.attr_changes ||= { value: }

    if ::User.current && ::User.current.role == :admin
      self.admin_limit = admin_lock_type == 'no_lock' ? nil : value
      attr_changes[:admin_limit] = admin_limit
      attr_changes[:admin_lock_type] = self.class.admin_lock_types[admin_lock_type]
    end

    usage = self.class.where(
      user_cluster_resource:,
      enabled: true
    ).where.not(
      confirmed: self.class.confirmed(:confirm_destroy)
    )
    # Relative adjustments require a current read under REPEATABLE READ, also
    # when another object consumes the same user's resource allowance.
    used = allocation_read_lock ? usage.order(:id).lock.pluck(:value).sum : usage.sum(:value)

    total = if new_record? || resource_transfer
              used + value
            else
              used - value_was + value
            end

    resource = user_cluster_resource.cluster_resource
    label = fmt_resource_label(resource)
    min = resource.min
    max = resource.max

    max_use = if resource_transfer
                user_cluster_resource.value - used
              else
                (value_was || value) + (user_cluster_resource.value - used)
              end

    if !admin_override && total > user_cluster_resource.value && total > used
      errors.add(:value, fmt_shortage(label, user_cluster_resource.value - used, max_use))
    end

    if !admin_override && value > max
      message = VpsAdmin::API::I18n.t(
        'errors.resource_allocation.maximum', owner: fmt_class_name, limit: fmt_value(max), resource: label
      )
      errors.add(:value, message)

    elsif !admin_override && value < min
      message = VpsAdmin::API::I18n.t(
        'errors.resource_allocation.minimum', owner: fmt_class_name, limit: fmt_value(min), resource: label
      )
      errors.add(:value, message)
    end

    step = resource.stepsize
    if (value % step) != 0
      errors.add(
        :value, VpsAdmin::API::I18n.t('errors.resource_allocation.step', resource: label, step: fmt_value(step))
      )
    end

    return unless admin_limit

    lock_values = { resource: label, limit: fmt_value(admin_limit) }
    message = case admin_lock_type
              when 'absolute'
                VpsAdmin::API::I18n.t('errors.resource_allocation.lock_exact', **lock_values) if admin_limit != value
              when 'not_less'
                VpsAdmin::API::I18n.t('errors.resource_allocation.lock_minimum', **lock_values) if value < admin_limit
              when 'not_more'
                VpsAdmin::API::I18n.t('errors.resource_allocation.lock_maximum', **lock_values) if value > admin_limit
              end
    errors.add(:value, message) if message
  end

  def fmt_shortage(label, remaining, maximum)
    reason = VpsAdmin::API::I18n.t(
      'errors.resource_allocation.shortage',
      resource: label,
      environment: user_cluster_resource.environment.label,
      owner: capitalize_first_letter(fmt_object_name),
      remaining: fmt_value(remaining),
      maximum: fmt_value(maximum)
    )
    advice = case class_name
             when 'Vps'
               VpsAdmin::API::I18n.t('errors.resource_allocation.reconfigure_vps')
             when 'DatasetInPool'
               VpsAdmin::API::I18n.t('errors.resource_allocation.reconfigure_dataset')
             else
               VpsAdmin::API::I18n.t('errors.resource_allocation.contact_support')
             end
    "#{reason} #{advice}"
  end

  def fmt_class_name
    case class_name
    when 'Vps'
      'VPS'
    when 'DatasetInPool'
      VpsAdmin::API::I18n.t('errors.resource_allocation.owners.dataset')
    when 'EnvironmentUserConfig'
      VpsAdmin::API::I18n.t('errors.resource_allocation.owners.user')
    else
      class_name
    end
  end

  def fmt_object_name
    owner = fmt_class_name
    return owner if new_record?

    case class_name
    when 'Vps'
      "#{owner} #{row_id}"
    when 'DatasetInPool'
      begin
        "#{owner} #{::DatasetInPool.find(row_id).dataset.full_name}"
      rescue ActiveRecord::RecordNotFound
        "#{owner} #{row_id}"
      end
    when 'EnvironmentUserConfig'
      begin
        env_cfg = ::EnvironmentUserConfig.find(row_id)
        "#{owner} #{env_cfg.user_id} #{env_cfg.user.login}"
      rescue ActiveRecord::RecordNotFound
        owner
      end
    else
      owner
    end
  end

  def fmt_resource_label(resource)
    return resource.label if ::I18n.locale == VpsAdmin::API::I18n::DEFAULT_LOCALE
    return resource.label unless DEFAULT_RESOURCE_LABELS[resource.name]&.include?(resource.label)

    VpsAdmin::API::I18n.t("attributes.#{resource.name}.label", default: resource.label)
  end

  def fmt_value(value)
    case user_cluster_resource.cluster_resource.name
    when 'diskspace', 'memory', 'swap'
      return '0 B' if value == 0 && ::I18n.locale == :cs

      number_to_human_size(value * 1024 * 1024)
    else
      value
    end
  end

  def capitalize_first_letter(str)
    str[0].upcase + str[1..]
  end
end
