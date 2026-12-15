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

    private function row(string $key, mixed $value, int $userId = 2, string $namespace = 'ui'): object
    {
        return (object) [
            'namespace' => $namespace, 'key' => $key, 'value' => $value,
            'user' => (object) ['id' => $userId],
        ];
    }
}
