<?php

use PHPUnit\Framework\TestCase;

final class OAuthThemeContinuityTest extends TestCase
{
    public function testLoginForwardsOnlyBoundedPreferencesWithIndependentReturnOptIn(): void
    {
        foreach (['light', 'dark', 'auto', null, ['dark'], 'invalid'] as $value) {
            $result = $this->flow('login', $value);
            $expected = is_string($value) && in_array($value, ['light', 'dark', 'auto'], true) ? $value : 'auto';
            self::assertSame([
                'ui_locales' => 'cs', 'theme' => $expected, 'theme_return' => '1', 'user' => 'test-user',
            ], $result['query']);
            self::assertSame($expected, $result['session']['oauth_theme']);
            self::assertArrayNotHasKey('login_theme', $result['session']);
        }
    }

    public function testSuccessfulReturnCreatesAnExpiringOneUseHandoffAfterLoginInitialization(): void
    {
        foreach (['light' => 'auto', 'dark' => 'light', 'auto' => 'dark'] as $theme => $initiating) {
            $result = $this->flow('callback', $theme, $initiating);
            self::assertSame(['setup', 'token', 'current', 'language', 'description', 'csrf', 'touch', 'redirect'], $result['events']);
            self::assertSame('?page=about', $result['redirect']);
            self::assertSame($initiating, $result['handoff']['initiating']);
            self::assertSame($theme, $result['handoff']['selected']);
            self::assertGreaterThanOrEqual(time() + 118, $result['handoff']['expires_at']);
            self::assertLessThanOrEqual(time() + 120, $result['handoff']['expires_at']);
            self::assertSame(['initiating' => $initiating, 'override' => $theme], $result['first']);
            self::assertNull($result['second']);
            self::assertArrayNotHasKey('login_theme', $result['session']);
            self::assertArrayNotHasKey('oauth_theme', $result['session']);
        }
    }

    public function testEchoOrMissingOrInvalidReturnProvidesOnlyATransientFallback(): void
    {
        foreach ([null, ['light'], 'invalid', 'dark'] as $value) {
            self::assertSame(['initiating' => 'dark', 'override' => null], $this->flow('callback', $value)['first']);
        }
        self::assertSame(['initiating' => 'auto', 'override' => null], $this->flow('callback', 'auto', 'auto')['first']);
        foreach ([null, ['dark'], 'invalid'] as $pending) {
            $result = $this->flow('callback', 'light', $pending);
            self::assertNull($result['handoff']);
            self::assertNull($result['first']);
        }
    }

    public function testCallbackErrorsAndLoginFailuresNeverCreateAHandoff(): void
    {
        foreach (['token', 'description', 'touch', 'no-code'] as $failure) {
            $result = $this->flow('callback', 'light', 'dark', $failure);
            self::assertArrayNotHasKey('login_theme', $result['session']);
            self::assertArrayNotHasKey('oauth_theme', $result['session']);
            self::assertNotContains('redirect', $result['events']);
            self::assertNotEmpty($result['messages']);
        }
    }

    public function testExpiredMalformedAndUnauthenticatedHandoffsAreDiscarded(): void
    {
        foreach ([
            ['initiating' => 'dark', 'expires_at' => time() - 1],
            ['initiating' => 'dark', 'expires_at' => (string) (time() + 120)],
            ['initiating' => ['dark'], 'expires_at' => time() + 120],
            ['initiating' => '</script>', 'expires_at' => time() + 120],
            ['theme' => 'dark', 'expires_at' => time() + 120],
            null,
        ] as $handoff) {
            self::assertNull($this->flow('consume', $handoff)['first']);
        }
        self::assertNull($this->flow('consume-guest', ['initiating' => 'dark', 'selected' => 'light', 'expires_at' => time() + 120])['first']);
    }

    private function flow(string $action, mixed $theme, mixed $pending = 'dark', string $failure = ''): array
    {
        $directory = sys_get_temp_dir() . '/oauth-theme-' . bin2hex(random_bytes(6));
        mkdir($directory, 0o700);
        $script = <<<'PHP'
            $root = $argv[1];
            [$action, $theme, $pending, $failure] = json_decode($argv[2], true);
            session_save_path($argv[3]);
            session_start();
            $events = []; $messages = [];
            $_SESSION = ['access_url' => '?page=about', 'oauth_theme' => $pending,
                'login_theme' => ['theme' => 'auto', 'expires_at' => time() + 120]];
            $_GET = ['action' => $action, 'code' => 'synthetic-code', 'state' => 'synthetic-state', 'theme' => $theme, 'user' => 'test-user'];
            $_POST = $action === 'login' ? ['theme' => $theme] : [];
            $_SERVER['REQUEST_METHOD'] = $action === 'login' ? 'POST' : 'GET';
            if ($failure === 'no-code') { unset($_GET['code']); $_GET['error'] = 'access_denied'; }
            foreach (['USER', 'POWERUSER', 'ADMIN', 'SUPERADMIN'] as $i => $priv) define('PRIV_' . $priv, $i + 1);
            define('OAUTH2_CLIENT_ID', 'synthetic-client'); define('OAUTH2_CLIENT_SECRET', 'synthetic-secret');
            function local_redirect_target($target, $fallback = null) { return $target ?? $fallback; }
            function user_language_code($user) { return 'en'; }
            function set_request_time_zone($zone) {}
            function csrf_init() { $GLOBALS['events'][] = 'csrf'; }
            function isLoggedIn() { return $_SESSION['logged_in'] ?? false; }
            function isAdmin() { return false; }
            function h($value) { return htmlspecialchars($value, ENT_QUOTES, 'UTF-8'); }
            function webui_current_api_language($langs) { return 'cs'; }
            if (!function_exists('_')) { function _($value) { return $value; } }
            function result($extra = []) {
                echo json_encode($extra + ['events' => $GLOBALS['events'], 'messages' => $GLOBALS['messages'], 'session' => $_SESSION]);
                exit;
            }
            function redirect($target) {
                $GLOBALS['events'][] = 'redirect';
                $handoff = $_SESSION['login_theme'] ?? null;
                result(['redirect' => $target, 'handoff' => $handoff, 'first' => consume_login_theme(), 'second' => consume_login_theme()]);
            }
            $provider = new class {
                function requestAuthorizationCode($query) { result(['query' => $query]); }
                function requestAccessToken() {
                    $GLOBALS['events'][] = 'token';
                    if ($GLOBALS['failure'] === 'token') throw new RuntimeException('synthetic token rejection');
                }
                function jsonSerialize() { return ['access_token' => 'synthetic-token']; }
            };
            $api = new class($provider) {
                public $user;
                function __construct(public $provider) {
                    $this->user = new class {
                        function current() {
                            $GLOBALS['events'][] = 'current';
                            return (object) ['id' => 2, 'login' => 'test-user', 'level' => 1, 'preferred_session_length' => 3600];
                        }
                        function touch($id) {
                            $GLOBALS['events'][] = 'touch';
                            if ($GLOBALS['failure'] === 'touch') throw new RuntimeException('synthetic touch failure');
                        }
                    };
                }
                function authenticate($name, $options) { $GLOBALS['events'][] = 'setup'; }
                function getAuthenticationProvider() { return $this->provider; }
                function setLanguage($language) { $GLOBALS['events'][] = 'language'; }
                function setup($reload) {
                    $GLOBALS['events'][] = 'description';
                    if ($GLOBALS['failure'] === 'description') throw new RuntimeException('synthetic setup failure');
                }
                function getDescription() { return []; }
            };
            $xtpl = new class {
                function perex($title, $message = '') { $GLOBALS['messages'][] = [$title, $message]; }
            };
            require $root . '/lib/login.lib.php';
            require $root . '/lib/theme.lib.php';
            if (str_starts_with($action, 'consume')) {
                $_SESSION = ['logged_in' => $action === 'consume', 'login_theme' => $theme];
                result(['first' => consume_login_theme(), 'second' => consume_login_theme()]);
            }
            require $root . '/pages/page_login.php';
            result();
            PHP;
        try {
            $process = proc_open([
                PHP_BINARY, '-d', 'display_errors=stderr', '-r', $script,
                dirname(__DIR__, 2), json_encode([$action, $theme, $pending, $failure]), $directory,
            ], [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
            self::assertIsResource($process);
            fclose($pipes[0]);
            $stdout = stream_get_contents($pipes[1]);
            $stderr = stream_get_contents($pipes[2]);
            fclose($pipes[1]);
            fclose($pipes[2]);
            self::assertSame(0, proc_close($process), $stderr);
            return json_decode($stdout, true, flags: JSON_THROW_ON_ERROR);
        } finally {
            foreach (glob($directory . '/*') as $file) {
                unlink($file);
            }
            rmdir($directory);
        }
    }
}
