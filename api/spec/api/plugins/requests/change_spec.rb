# frozen_string_literal: true

RSpec.describe 'VpsAdmin::API::Resources::UserRequest::Change', requires_plugins: :requests do
  before do
    header 'Accept', 'application/json'
    SpecSeed.user
    SpecSeed.other_user
    SpecSeed.admin
    ensure_mailer_available!
  end

  def index_path
    vpath('/user_request/changes')
  end

  def show_path(id)
    vpath("/user_request/changes/#{id}")
  end

  def resolve_path(id)
    vpath("/user_request/changes/#{id}/resolve")
  end

  def json_get(path, params = nil)
    get path, params, {
      'CONTENT_TYPE' => 'application/json',
      'rack.input' => StringIO.new('{}')
    }
  end

  def json_post(path, payload, env = {})
    post path, JSON.dump(payload), { 'CONTENT_TYPE' => 'application/json' }.merge(env)
  end

  def json_put(path, payload)
    put path, JSON.dump(payload), { 'CONTENT_TYPE' => 'application/json' }
  end

  def changes
    json.dig('response', 'changes') ||
      json.dig('response', 'user_request_changes') ||
      json.dig('response', 'change_requests') ||
      []
  end

  def change_obj
    json.dig('response', 'change') ||
      json.dig('response', 'user_request_change') ||
      json.dig('response', 'change_request') ||
      json['response']
  end

  def errors
    json.dig('response', 'errors') || json['errors'] || {}
  end

  def response_message
    json['message'] || json.dig('response', 'message') || json['error']
  end

  def expect_status(code)
    path = last_request&.path
    message = "Expected status #{code} for #{path}, got #{last_response.status} body=#{last_response.body}"
    expect(last_response.status).to eq(code), message
  end

  def resource_id(value)
    value.is_a?(Hash) ? value['id'] : value
  end

  def build_change(user:, state:, attrs: {})
    record = ::ChangeRequest.new({
      user: user,
      state: state,
      api_ip_addr: '192.0.2.10',
      api_ip_ptr: 'ptr-192.0.2.10',
      change_reason: 'Need update',
      full_name: 'Spec User'
    }.merge(attrs))
    record.save!
    record
  end

  def change_payload(overrides = {})
    {
      change_reason: 'Spec change reason',
      full_name: 'Spec Changed'
    }.merge(overrides)
  end

  let(:user) { SpecSeed.user }
  let(:admin) { SpecSeed.admin }

  let!(:c_user_awaiting) do
    build_change(
      user: user,
      state: :awaiting,
      attrs: {
        change_reason: 'Spec change 1',
        full_name: 'Spec User One'
      }
    )
  end

  let!(:c_user_approved) do
    build_change(
      user: user,
      state: :approved,
      attrs: {
        change_reason: 'Spec change 2',
        full_name: 'Spec User Two'
      }
    )
  end

  let!(:c_other) do
    build_change(
      user: SpecSeed.other_user,
      state: :awaiting,
      attrs: {
        change_reason: 'Spec change other',
        full_name: 'Spec Other'
      }
    )
  end

  describe 'API description' do
    it 'includes user_request.change endpoints' do
      scopes = EndpointInventory.scopes_for_version(self, api_version)

      expect(scopes).to include(
        'user_request.change#index',
        'user_request.change#show',
        'user_request.change#create',
        'user_request.change#resolve'
      )
    end
  end

  describe 'Index' do
    it 'rejects unauthenticated access' do
      json_get index_path

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'lists own requests for normal users in descending id order' do
      as(user) { json_get index_path }

      expect_status(200)
      expect(json['status']).to be(true)

      ids = changes.map { |row| row['id'].to_i }
      expect(ids).to eq([c_user_approved.id, c_user_awaiting.id])
      expect(ids).not_to include(c_other.id)

      changes.each do |row|
        expect(resource_id(row['user']).to_i).to eq(user.id)
        expect(row).not_to have_key('raw_user_id')
      end
    end

    it 'supports state filter for normal users' do
      as(user) { json_get index_path, change: { state: 'approved' } }

      expect_status(200)
      expect(json['status']).to be(true)

      ids = changes.map { |row| row['id'].to_i }
      expect(ids).to eq([c_user_approved.id])
    end

    it 'does not expose handling admin details to normal users through includes' do
      admin.update!(
        full_name: 'Private Request Operator',
        email: 'requests-admin@example.test',
        address: 'Request team private address',
        info: 'internal request handling note'
      )
      request = build_change(
        user: user,
        state: :approved,
        attrs: {
          admin: admin,
          change_reason: 'Resolved private-admin request',
          full_name: 'Spec User Three'
        }
      )

      as(user) { json_get index_path, _meta: { includes: ['admin'] } }

      expect_status(200)
      expect(json['status']).to be(true)

      row = changes.find { |item| item['id'].to_i == request.id }
      expect(row).not_to be_nil
      expect(row).not_to have_key('admin')
      expect(last_response.body).not_to include('Private Request Operator')
      expect(last_response.body).not_to include('requests-admin@example.test')
      expect(last_response.body).not_to include('Request team private address')
      expect(last_response.body).not_to include('internal request handling note')
    end

    it 'lists all requests for admins' do
      as(admin) { json_get index_path }

      expect_status(200)
      expect(json['status']).to be(true)

      ids = changes.map { |row| row['id'].to_i }
      expect(ids).to eq([c_other.id, c_user_approved.id, c_user_awaiting.id])

      changes.each do |row|
        expect(row['raw_user_id']).to eq(resource_id(row['user']))
      end
    end

    it 'preserves the raw user ID when the user is hard-deleted' do
      raw_user_id = SpecSeed.other_user.id
      SpecSeed.other_user.update!(object_state: :hard_delete)

      as(admin) { json_get index_path }

      expect_status(200)
      row = changes.find { |item| item['id'].to_i == c_other.id }
      expect(row['user']).to be_nil
      expect(row['raw_user_id']).to eq(raw_user_id)
    end

    it 'keeps the user association when the user is soft-deleted' do
      user_id = SpecSeed.other_user.id
      SpecSeed.other_user.update!(object_state: :soft_delete)

      as(admin) { json_get index_path }

      expect_status(200)
      row = changes.find { |item| item['id'].to_i == c_other.id }
      expect(resource_id(row['user'])).to eq(user_id)
      expect(row['raw_user_id']).to eq(user_id)
    end
  end

  describe 'Show' do
    it 'rejects unauthenticated access' do
      json_get show_path(c_user_awaiting.id)

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'shows own request for normal users' do
      as(user) { json_get show_path(c_user_awaiting.id) }

      expect_status(200)
      expect(json['status']).to be(true)

      expect(change_obj).to include(
        'id',
        'state',
        'api_ip_addr',
        'api_ip_ptr',
        'created_at',
        'updated_at',
        'change_reason'
      )
      expect(change_obj['id'].to_i).to eq(c_user_awaiting.id)
      expect(change_obj).not_to have_key('raw_user_id')
    end

    it 'does not expose handling admin details to normal users on show through includes' do
      admin.update!(
        full_name: 'Private Show Operator',
        email: 'requests-show-admin@example.test',
        address: 'Request show private address',
        info: 'internal show handling note'
      )
      request = build_change(
        user: user,
        state: :approved,
        attrs: {
          admin: admin,
          change_reason: 'Resolved show request',
          full_name: 'Spec User Show'
        }
      )

      as(user) { json_get show_path(request.id), _meta: { includes: ['admin'] } }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(change_obj['id'].to_i).to eq(request.id)
      expect(change_obj).not_to have_key('admin')
      expect(last_response.body).not_to include('Private Show Operator')
      expect(last_response.body).not_to include('requests-show-admin@example.test')
      expect(last_response.body).not_to include('Request show private address')
      expect(last_response.body).not_to include('internal show handling note')
    end

    it 'returns 404 for other user requests' do
      as(user) { json_get show_path(c_other.id) }

      expect_status(404)
      expect(json['status']).to be(false)
    end

    it 'allows admins to view any request' do
      as(admin) { json_get show_path(c_other.id) }

      expect_status(200)
      expect(json['status']).to be(true)
      expect(change_obj['id'].to_i).to eq(c_other.id)
      expect(change_obj['raw_user_id']).to eq(SpecSeed.other_user.id)
    end

    it 'shows the raw user ID when the user is hard-deleted' do
      raw_user_id = SpecSeed.other_user.id
      SpecSeed.other_user.update!(object_state: :hard_delete)

      as(admin) { json_get show_path(c_other.id) }

      expect_status(200)
      expect(change_obj['user']).to be_nil
      expect(change_obj['raw_user_id']).to eq(raw_user_id)
    end

    it 'allows admins to see the handling admin association' do
      request = build_change(
        user: user,
        state: :approved,
        attrs: {
          admin: admin,
          change_reason: 'Admin-visible handled request',
          full_name: 'Spec User Admin'
        }
      )

      as(admin) { json_get show_path(request.id), _meta: { includes: ['admin'] } }

      expect_status(200)
      expect(json['status']).to be(true)

      admin_obj = change_obj.fetch('admin')
      expect(admin_obj['id'].to_i).to eq(admin.id)
      expect(admin_obj['login']).to eq(admin.login)
    end
  end

  describe 'Create' do
    it 'rejects unauthenticated access' do
      json_post index_path, change: change_payload

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'allows normal users to create change requests' do
      forwarded_client_ip = '203.0.113.9'
      socket_client_ip = '198.51.100.9'

      expect do
        as(user) do
          json_post(
            index_path,
            { change: change_payload },
            {
              'HTTP_CLIENT_IP' => forwarded_client_ip,
              'HTTP_X_REAL_IP' => '203.0.113.8',
              'REMOTE_ADDR' => socket_client_ip
            }
          )
        end
      end.to change(::ChangeRequest, :count).by(1)

      expect_status(200)
      expect(json['status']).to be(true)

      record = ::ChangeRequest.order(:id).last
      expect(record.user_id).to eq(user.id)
      expect(record.change_reason).to eq('Spec change reason')
      expect(record.api_ip_addr).to eq(socket_client_ip)
      expect(record.client_ip_addr).to eq(forwarded_client_ip)
      expect(record.client_ip_ptr).to eq("ptr-#{forwarded_client_ip}")
      expect(record.api_ip_ptr).to eq("ptr-#{socket_client_ip}")
    end

    it 'denies suspended users creating change requests' do
      user.record_object_state_change(
        :suspended,
        reason: 'spec suspended account',
        user: admin
      )
      user.update!(lockout: false, password_reset: false)
      mark_user_paid_until!(user)

      expect do
        as(user) { json_post index_path, change: change_payload }
      end.not_to change(::ChangeRequest, :count)

      expect_status(200)
      expect(json['status']).to be(false)
      expect(response_message).to include('Access forbidden')
    end

    it 'returns validation errors for missing change_reason' do
      as(user) { json_post index_path, change: change_payload.except(:change_reason) }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(errors.keys.map(&:to_s)).to include('change_reason')
    end

    it 'returns validation errors when no changes are provided' do
      as(user) { json_post index_path, change: { change_reason: 'Missing changes' } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(errors.keys.map(&:to_s)).to include('full_name', 'email', 'address')
    end
  end

  describe 'Resolve' do
    it 'rejects unauthenticated access' do
      json_post resolve_path(c_user_awaiting.id), change: { action: 'approve', reason: 'ok' }

      expect_status(401)
      expect(json['status']).to be(false)
    end

    it 'forbids normal users' do
      as(user) { json_post resolve_path(c_user_awaiting.id), change: { action: 'approve', reason: 'ok' } }

      expect_status(403)
      expect(json['status']).to be(false)
    end

    { deny: 'denied', ignore: 'ignored' }.each do |action, state|
      %i[anonymous user support].each do |role|
        it "rejects #{role} #{action} resolution without changing the request or user" do
          request_before = c_user_awaiting.attributes
          user_before = user.attributes.slice('full_name', 'email', 'address')
          chains_before = TransactionChain.count
          request = lambda do
            json_post resolve_path(c_user_awaiting.id), change: { action: action.to_s, reason: 'forbidden' }
          end

          if role == :anonymous
            request.call
          else
            as(SpecSeed.public_send(role), &request)
          end

          expect_status(role == :anonymous ? 401 : 403)
          expect(json['status']).to be(false)
          expect(c_user_awaiting.reload.attributes).to eq(request_before)
          expect(user.reload.attributes.slice('full_name', 'email', 'address')).to eq(user_before)
          expect(TransactionChain.count).to eq(chains_before)
        end
      end

      it "allows admins to #{action} without applying changes and rejects repeated resolution" do
        req = build_change(
          user: user,
          state: :awaiting,
          attrs: { full_name: 'Unwanted Name', email: 'unwanted@example.test', address: 'Unwanted Address' }
        )
        user_before = user.attributes.slice('full_name', 'email', 'address')
        mail_id = req.last_mail_id

        as(admin) { json_post resolve_path(req.id), change: { action: action.to_s, reason: 'Resolution reason' } }

        expect_status(200)
        expect(json['status']).to be(true)
        expect(req.reload).to have_attributes(
          state: state,
          admin_id: admin.id,
          admin_response: 'Resolution reason',
          last_mail_id: mail_id + 1
        )
        expect(user.reload.attributes.slice('full_name', 'email', 'address')).to eq(user_before)

        resolved_before = req.attributes
        chains_before = TransactionChain.count

        as(admin) { json_post resolve_path(req.id), change: { action: action.to_s, reason: 'Repeated reason' } }

        expect_status(200)
        expect(json['status']).to be(false)
        expect(errors.keys.map(&:to_s)).to include('state')
        expect(req.reload.attributes).to eq(resolved_before)
        expect(user.reload.attributes.slice('full_name', 'email', 'address')).to eq(user_before)
        expect(TransactionChain.count).to eq(chains_before)
      end
    end

    it 'allows admins to approve and applies changes' do
      req = build_change(
        user: user,
        state: :awaiting,
        attrs: {
          change_reason: 'Spec approve',
          full_name: 'Spec Changed'
        }
      )

      mail_id = req.last_mail_id

      as(admin) { json_post resolve_path(req.id), change: { action: 'approve', reason: 'ok' } }

      expect_status(200)
      expect(json['status']).to be(true)

      req.reload
      expect(req.state).to eq('approved')
      expect(req.admin_id).to eq(admin.id)
      expect(req.admin_response).to eq('ok')
      expect(req.last_mail_id).to eq(mail_id + 1)
      expect(user.reload.full_name).to eq('Spec Changed')
    end

    it 'returns state error when approving twice' do
      req = build_change(
        user: user,
        state: :awaiting,
        attrs: {
          change_reason: 'Spec approve again',
          full_name: 'Spec Changed'
        }
      )

      as(admin) { json_post resolve_path(req.id), change: { action: 'approve', reason: 'ok' } }

      expect_status(200)
      expect(json['status']).to be(true)

      as(admin) { json_post resolve_path(req.id), change: { action: 'approve', reason: 'again' } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(errors.keys.map(&:to_s)).to include('state')
    end

    it 'rejects resolving a request whose user is hard-deleted' do
      req = c_other
      SpecSeed.other_user.update!(object_state: :hard_delete)

      as(admin) { json_post resolve_path(req.id), change: { action: 'approve', reason: 'ok' } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(errors.keys.map(&:to_s)).to include('user')
      expect(req.reload.state).to eq('awaiting')
      expect(req.admin_id).to be_nil
    end

    it 'rejects ignoring a request with no user ID' do
      req = ::ChangeRequest.new(
        state: :awaiting,
        api_ip_addr: '192.0.2.12',
        api_ip_ptr: 'ptr-192.0.2.12',
        change_reason: 'Spec missing user',
        full_name: 'Spec Missing User'
      )
      req.save!(validate: false)

      as(admin) { json_post resolve_path(req.id), change: { action: 'ignore', reason: 'ok' } }

      expect_status(200)
      expect(json['status']).to be(false)
      expect(errors.keys.map(&:to_s)).to include('user')
      expect(req.reload.state).to eq('awaiting')
      expect(req.admin_id).to be_nil
    end
  end
end
