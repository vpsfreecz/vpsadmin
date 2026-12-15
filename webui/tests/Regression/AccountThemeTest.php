<?php

use PHPUnit\Framework\TestCase;

require_once dirname(__DIR__, 2) . '/lib/functions.lib.php';
require_once dirname(__DIR__, 2) . '/lib/theme.lib.php';

final class AccountThemeTest extends TestCase
{
    public function testOnlyAnOrdinaryLoggedInIdentityCanLoadOrEditTheAccountTheme(): void
    {
        $_SESSION = ['logged_in' => true, 'user' => ['id' => 2]];
        self::assertSame('2', webui_theme_account_id());

        $_SESSION['context_switch'] = true;
        self::assertNull(webui_theme_account_id());
        self::assertNull(webui_account_theme());

        $_SESSION = ['logged_in' => true];
        self::assertNull(webui_account_theme());

        $_SESSION = ['logged_in' => false, 'user' => ['id' => 2]];
        self::assertNull(webui_account_theme());
    }

    public function testUnreadableSettingsAreCachedOnlyForTheirCurrentIdentity(): void
    {
        global $api;

        $resource = new class {
            public bool $index = true;
            public array $queries = [];

            public function list($query)
            {
                $this->queries[] = $query;
                throw new \Httpful\Exception\JsonParseException('Synthetic invalid JSON');
            }
        };
        $api = (object) ['webui_user_setting' => $resource];
        $_SESSION = ['logged_in' => true, 'user' => ['id' => 2]];
        self::assertNull(webui_account_theme());
        self::assertNull(webui_account_theme());
        self::assertSame([['namespace' => 'ui', 'limit' => 64]], $resource->queries);

        $_SESSION['user']['id'] = 3;
        self::assertNull(webui_account_theme());
        self::assertCount(2, $resource->queries);
    }

    public function testCanonicalSelectionChecksNamespaceOwnerAndExactScalar(): void
    {
        $legacy = $this->row('settings', '{"theme":"light"}');
        $irrelevant = [$this->row('theme', 'light', 3), $this->row('theme', 'light', 2, 'tips'), $legacy];
        foreach (['auto', 'light', 'dark'] as $value) {
            self::assertSame($value, webui_theme_from_settings([...$irrelevant, $this->row('theme', $value)], '2'));
        }
        foreach (['"dark"', 'DARK', ' dark', 'system', null, ['dark'], (object) ['theme' => 'dark']] as $value) {
            self::assertSame('auto', webui_theme_from_settings([$legacy, $this->row('theme', $value)], '2'));
        }
    }

    public function testOnlyMissingCanonicalSettingUsesLegacyObject(): void
    {
        self::assertSame('auto', webui_theme_from_settings([], '2'));
        self::assertSame('dark', webui_theme_from_settings([$this->row('settings', (object) ['theme' => 'dark'])], '2'));
        self::assertSame('light', webui_theme_from_settings([$this->row('settings', '{"theme":"light"}')], '2'));
        foreach (['{"theme":"system"}', '{"theme":"Light"}', '"light"', 'invalid', ['theme' => 'dark']] as $value) {
            self::assertSame('auto', webui_theme_from_settings([$this->row('settings', $value)], '2'));
        }
    }

    public function testSaveRequiresAnExactReceiptAndDistinguishesUncertaintyFromRejection(): void
    {
        global $api;

        $resource = new class {
            public bool $set = true;
            public mixed $reply;
            public array $requests = [];

            public function set(...$request)
            {
                $this->requests[] = $request;
                if ($this->reply instanceof \Throwable) {
                    throw $this->reply;
                }
                return $this->reply;
            }
        };
        $api = (object) ['webui_user_setting' => $resource];
        foreach ([
            [$this->row('theme', 'dark'), null],
            [$this->row('theme', 'dark', 3), 'Could not confirm the account theme change.'],
            [$this->row('theme', '"dark"'), 'Could not confirm the account theme change.'],
            [$this->row('settings', 'dark'), 'Could not confirm the account theme change.'],
            [$this->row('theme', 'dark', 2, 'tips'), 'Could not confirm the account theme change.'],
        ] as [$row, $expected]) {
            $receipt = $this->createStub(\HaveAPI\Client\Response::class);
            $receipt->method('isOk')->willReturn(true);
            $receipt->method('getResponse')->willReturn($row);
            $saved = $this->createStub(\HaveAPI\Client\ResourceInstance::class);
            $saved->method('getApiResponse')->willReturn($receipt);
            $resource->reply = $saved;
            self::assertSame($expected, webui_save_account_theme('2', 'dark'));
        }

        $rejection = $this->createStub(\HaveAPI\Client\Response::class);
        $rejection->method('isOk')->willReturn(false);
        $resource->reply = new \HaveAPI\Client\Exception\ActionFailed($rejection, 'Fixture rejection');
        self::assertSame('Could not save the account theme.', webui_save_account_theme('2', 'dark'));
        $resource->reply = new \Httpful\Exception\JsonParseException('Fixture missing receipt');
        self::assertSame('Could not confirm the account theme change.', webui_save_account_theme('2', 'dark'));
        self::assertSame(array_fill(0, 7, ['ui', 'theme', ['value' => 'dark']]), $resource->requests);
    }

    public function testAdminPartialSaveKeepsPaymentFieldsAndRetriesOnlyTheme(): void
    {
        foreach ([' +00100 ' => 100, ' +0200 ' => 200] as $input => $amount) {
            $failed = $this->adminProfileSave(['m_monthly_payment' => $input]);
            $writes = ['update member', ...($amount === 100 ? [] : ['update payment']), 'save theme'];
            self::assertSame($writes, $failed['writes']);
            self::assertSame('Could not save the account theme.', $failed['feedback'][0]);
            self::assertSame('The user was successfully updated.', $failed['feedback'][1]);
            self::assertSame('2099-01-01T00:00:00Z', $failed['paidUntil']);
            self::assertSame($amount, $failed['form']['m_monthly_payment']);
            self::assertSame('Confirmed info', $failed['form']['m_info']);
            self::assertSame('UTC', $failed['form']['time_zone']);
            self::assertSame('1', (string) $failed['form']['language']);
            self::assertSame('dark', $failed['form']['account_theme']);
            self::assertSame('auto', $failed['form']['account_theme_baseline']);

            $retried = $this->adminProfileSave(
                array_map('strval', $failed['form']),
                $failed['member']
            );
            self::assertSame(['save theme'], $retried['writes']);
            self::assertSame('?page=adminm&action=edit&id=2', $retried['redirect']);
        }
    }

    private function adminProfileSave(array $fields, ?array $member = null): array
    {
        $script = <<<'PHP'
            function record($name) { $GLOBALS['writes'][] = $name; }
            function finish($fields) {
                echo json_encode($fields + ['writes' => $GLOBALS['writes'], 'member' => $GLOBALS['member']]);
                exit;
            }
            function isLoggedIn() { return true; }
            function isAdmin() { return true; }
            function payments_enabled() { return true; }
            function h($value) { return htmlspecialchars((string) $value, ENT_QUOTES); }
            function csrf_check($name, $token) {}
            function webui_theme_account_id() { return '2'; }
            function webui_theme_preference($value) { return in_array($value, ['auto', 'light', 'dark'], true) ? $value : null; }
            function webui_account_theme() { return 'auto'; }
            function webui_account_theme_write_resource() { return new stdClass(); }
            function webui_save_account_theme($id, $value) {
                record('save theme');
                return $GLOBALS['retry'] ? null : 'Could not save the account theme.';
            }
            function lang_code_by_id($id) { return false; }
            function set_request_time_zone($zone) {}
            function tolocaltz($value) { return $value; }
            function api_param_choice_label($desc, $value) { return $value; }
            function post_val($field, $default) { return $_POST[$field] ?? $default; }
            function time_zone_options($empty) { return []; }
            function api_param_to_form_pure($field, $desc, $value, ...$args) {
                $GLOBALS['xtpl']->form[$field] = $_POST[$field] ?? $value;
            }
            function user_payment_info($user) { $GLOBALS['xtpl']->paidUntil = $user->paid_until; }
            function notify_user($title, $message) {}
            function redirect($target) { finish(['redirect' => $target]); }

            $xtpl = new class {
                public array $form = [], $feedback = [];
                public $paidUntil;
                public function __call($method, $args) {}
                public function form_add_input($label, $type, $size, $field, $value, ...$rest) { $this->form[$field] = $value; }
                public function form_add_select($label, $field, $options, $value, ...$rest) { $this->form[$field] = $value; }
                public function form_add_textarea($label, $cols, $rows, $field, $value, ...$rest) { $this->form[$field] = $value; }
                public function form_add_checkbox($label, $field, $value, $checked, ...$rest) {
                    $this->form_add_checkbox_pure($field, $value, $checked);
                }
                public function form_add_checkbox_pure($field, $value, $checked, ...$rest) {
                    if ($checked) { $this->form[$field] = $value; }
                }
                public function form_set_hidden_fields($fields) { $this->form += $fields; }
                public function perex($title, $detail) { $this->feedback = [$title, $detail]; }
                public function form_out($label) {
                    finish(['form' => $this->form, 'feedback' => $this->feedback, 'paidUntil' => $this->paidUntil]);
                }
            };
            $writes = [];
            $cfg_privlevel = [99 => 'Administrator'];
            [$fields, $member] = json_decode($argv[2], true, flags: JSON_THROW_ON_ERROR);
            $retry = $member !== null;
            $member ??= [
                'id' => 2, 'monthly_payment' => 100, 'paid_until' => '2099-01-01T00:00:00Z',
                'login' => 'fixture-admin', 'level' => 99, 'info' => '', 'mailer_enabled' => true,
                'language_id' => 1, 'time_zone' => null, 'password_reset' => false, 'lockout' => false,
                'created_at' => '2025-01-01T00:00:00Z', 'expiration_date' => null, 'object_state' => 'active',
            ];
            $user = new class {
                public function __get($name) {
                    if ($name === 'mail_role_recipient') {
                        return new class { public function list() { return []; } };
                    }
                    return $GLOBALS['member'][$name];
                }
                public function update($values) {
                    record('update member');
                    $values['info'] = 'Confirmed info';
                    $GLOBALS['member'] = array_replace($GLOBALS['member'], $values);
                    // The real User Update has no payment plugin fields.
                    return new class($values) {
                        public function __construct(private array $values) {}
                        public function attributes() { return $this->values; }
                        public function __get($name) {
                            if ($name === 'language_id') { return (int) $this->values['language']; }
                            throw new RuntimeException('Unexpected User Update field: ' . $name);
                        }
                        public function __set($name, $value) {
                            throw new RuntimeException('Cannot write to User Update field: ' . $name);
                        }
                    };
                }
            };
            $action = new class {
                public function getParameters($type) { return (object) ['object_state' => null, 'language' => null]; }
            };
            $api = (object) [
                'user_request' => null,
                'user' => new class($user, $action) {
                    public $update;
                    public function __construct(private $user, public $index) { $this->update = $index; }
                    public function show($id) { return $this->user; }
                },
                'vps' => new class {
                    public function list($params) { return $this; }
                    public function getTotalCount() { return 0; }
                },
                'user_account' => new class {
                    public function update($id, $values) {
                        record('update payment');
                        $GLOBALS['member']['monthly_payment'] = $values['monthly_payment'];
                        return (object) $values;
                    }
                },
            ];
            $_SESSION = ['user' => ['id' => 2]];
            $_SERVER['REQUEST_METHOD'] = 'POST';
            $_GET = ['action' => 'edit_member', 'id' => '2'];
            $_POST = $fields + [
                'language' => '1', 'time_zone' => 'UTC',
                'm_nick' => 'fixture-admin', 'm_level' => '99', 'm_info' => 'Submitted info',
                'account_theme' => 'dark', 'account_theme_baseline' => 'auto',
            ];
            $_POST['csrf_token'] = 'fixture';
            require $argv[1];
            PHP;
        $process = proc_open(
            [PHP_BINARY, '-d', 'display_errors=stderr', '-r', $script,
                dirname(__DIR__, 2) . '/pages/page_adminm.php', json_encode([$fields, $member], JSON_THROW_ON_ERROR)],
            [1 => ['pipe', 'w'], 2 => ['pipe', 'w']],
            $pipes
        );
        self::assertIsResource($process);
        $output = stream_get_contents($pipes[1]);
        $errors = stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        self::assertSame(0, proc_close($process), $errors);
        self::assertSame('', $errors);
        return json_decode($output, true, flags: JSON_THROW_ON_ERROR);
    }

    private function row(string $key, mixed $value, int $userId = 2, string $namespace = 'ui'): object
    {
        return (object) [
            'namespace' => $namespace, 'key' => $key, 'value' => $value,
            'user' => (object) ['id' => $userId],
        ];
    }
}
