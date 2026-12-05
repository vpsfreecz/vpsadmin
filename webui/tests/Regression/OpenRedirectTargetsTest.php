<?php

use PHPUnit\Framework\TestCase;

final class OpenRedirectTargetsTest extends TestCase
{
    public function testRedirectTargetsAreRestrictedToLocalUrls(): void
    {
        require_once dirname(__DIR__, 2) . '/lib/functions.lib.php';
        require_once dirname(__DIR__, 2) . '/lib/vps.lib.php';
        require_once dirname(__DIR__, 2) . '/lib/xtemplate.lib.php';

        $fallbackCases = [
            'https://attacker.example/path',
            '//attacker.example/path',
            '///attacker.example/path',
            '\\attacker.example\\path',
            'javascript:alert(1)',
            "?page=login\r\nLocation: https://attacker.example/",
            '',
            null,
        ];

        foreach ($fallbackCases as $target) {
            self::assertSame('?page=', local_redirect_target($target));
        }

        $localCases = [
            '?page=cluster' => '?page=cluster',
            './index.php?page=cluster' => './index.php?page=cluster',
            '/index.php?page=cluster' => '/index.php?page=cluster',
            'index.php?page=cluster' => 'index.php?page=cluster',
        ];

        foreach ($localCases as $target => $expected) {
            self::assertSame($expected, local_redirect_target($target));
        }

        $xtpl = new XTemplate('', '', null, 'main', false);

        $_GET = ['prev_url' => base64_encode('https://attacker.example/')];
        self::assertSame('./index.php', $xtpl->get_prev_url());

        $_GET = ['prev_url' => '%%%'];
        self::assertSame('./index.php', $xtpl->get_prev_url());

        $_GET = ['prev_url' => base64_encode('?page=cluster')];
        self::assertSame('?page=cluster', $xtpl->get_prev_url());

        $_GET = [];
        self::assertSame('./index.php', $xtpl->get_prev_url());

        $_SERVER['HTTP_HOST'] = 'admin.example';

        $_GET = ['action' => 'info'];
        $_SERVER['REQUEST_URI'] = '/?page=adminvps&action=info&run=restart&veid=101&t=csrf';
        $_SERVER['HTTP_REFERER'] = 'https://admin.example/?page=adminvps&action=info&veid=101';
        self::assertSame('/?page=adminvps&action=info&veid=101', vps_run_redirect_path(101));

        $_GET = [];
        $_SERVER['REQUEST_URI'] = '/?page=adminvps&run=stop&veid=101&t=csrf';
        $_SERVER['HTTP_REFERER'] = 'https://admin.example/?page=adminvps&action=list&from_id=100&limit=1';
        self::assertSame(
            '/?page=adminvps&action=list&from_id=100&limit=1',
            vps_run_redirect_path(101)
        );

        $_GET = ['action' => 'info'];
        $_SERVER['REQUEST_URI'] = '/?page=adminvps&action=info&run=restart&veid=101&t=csrf';
        $_SERVER['HTTP_REFERER'] = 'https://admin.example/?page=adminvps&action=info&run=restart&veid=101&t=csrf';
        self::assertSame('?page=adminvps&action=info&veid=101', vps_run_redirect_path(101));

        $_SERVER['HTTP_REFERER'] = 'https://attacker.example/?page=adminvps&action=info&veid=101';
        self::assertSame('?page=adminvps&action=info&veid=101', vps_run_redirect_path(101));
    }

    public function testVpsRunFallbacksHandleOriginOnlyAndUnavailableReferrers(): void
    {
        require_once dirname(__DIR__, 2) . '/lib/functions.lib.php';
        require_once dirname(__DIR__, 2) . '/lib/vps.lib.php';

        $_SERVER['HTTP_HOST'] = 'admin.example';

        foreach (['list', 'info'] as $action) {
            $_GET = ['action' => $action];
            $_SERVER['REQUEST_URI'] = "/?page=adminvps&action={$action}&run=restart&veid=101&t=csrf";
            $expected = $action === 'info'
                ? '?page=adminvps&action=info&veid=101'
                : '?page=adminvps&action=list';

            foreach ([
                null,
                '',
                'https://admin.example',
                'https://admin.example/',
                'https://admin.example?',
                'https://admin.example/?',
                'https://attacker.example/?page=adminvps&action=info&veid=101',
                'https://admin.example' . $_SERVER['REQUEST_URI'],
            ] as $referer) {
                if ($referer === null) {
                    unset($_SERVER['HTTP_REFERER']);
                } else {
                    $_SERVER['HTTP_REFERER'] = $referer;
                }

                self::assertSame($expected, vps_run_redirect_path(101));
            }
        }
    }

    public function testVpsRunRedirectsPreserveRootQueriesAndFilteredTargets(): void
    {
        require_once dirname(__DIR__, 2) . '/lib/functions.lib.php';
        require_once dirname(__DIR__, 2) . '/lib/vps.lib.php';

        $_SERVER['HTTP_HOST'] = 'admin.example';
        $_GET = ['action' => 'info'];
        $_SERVER['REQUEST_URI'] = '/?page=adminvps&action=info&run=restart&veid=101&t=csrf';

        foreach ([
            'https://admin.example?page=adminvps&action=list'
                => '/?page=adminvps&action=list',
            'https://admin.example/?page=adminvps&action=info&veid=101'
                => '/?page=adminvps&action=info&veid=101',
            'https://admin.example/?page=adminvps&action=list&from_id=100&limit=1&user=2'
                => '/?page=adminvps&action=list&from_id=100&limit=1&user=2',
        ] as $referer => $expected) {
            $_SERVER['HTTP_REFERER'] = $referer;
            self::assertSame($expected, vps_run_redirect_path(101));
        }
    }

    public function testExplicitVpsListContextSurvivesUnavailableReferrers(): void
    {
        require_once dirname(__DIR__, 2) . '/lib/functions.lib.php';
        require_once dirname(__DIR__, 2) . '/lib/vps.lib.php';

        $source = '?page=adminvps&action=list&limit=1&from_id=100&curpage=2&pagination=1'
            . '&user=2&node=3&location=4&environment=5&object_state=active'
            . '&user_namespace_map=6&incident_policy=stop&incident_status=reported';
        $_POST = [];
        $_GET = ['run' => 'start', 'return_url' => $source];
        $_SERVER['HTTP_HOST'] = 'admin.example';
        foreach ([null, 'https://admin.example/', 'https://admin.example/?page=adminvps&action=info&veid=101'] as $referer) {
            $_SERVER['HTTP_REFERER'] = $referer;
            self::assertSame($source, vps_run_redirect_path(101));
        }

        $_GET = ['return_url' => '?page=adminvps'];
        self::assertSame('?page=adminvps', vps_list_return_url());
        $_GET = [];
        $_POST = ['return_url' => $source];
        self::assertSame($source, vps_list_return_url());
        self::assertSame('&return_url=' . urlencode($source), vps_list_return_query());
    }

    public function testVpsReturnTargetsRejectMutationsAndUnsafeInput(): void
    {
        require_once dirname(__DIR__, 2) . '/lib/functions.lib.php';
        require_once dirname(__DIR__, 2) . '/lib/vps.lib.php';

        $_POST = [];
        $_SERVER['HTTP_HOST'] = 'admin.example';
        $_SERVER['HTTP_REFERER'] = 'https://attacker.example/';
        foreach ([
            null, [], '', 'https://attacker.example/?page=adminvps&action=list',
            '//attacker.example/?page=adminvps', '?page=adminvps\\evil',
            "?page=adminvps\r\nLocation: https://attacker.example/",
            '/logout.php?page=adminvps', '?page=cluster', '?page[]=adminvps',
            '?page=adminvps&action[]=list', '?page=adminvps&action=delete2&veid=101',
            '?page=adminvps&action=migrate-submit', '?page=adminvps&action=info&veid=101',
            '?page=adminvps&action=list&run=stop', '?page=adminvps&run[]=start',
            '?page=adminvps&t=csrf', '?page=adminvps&return_url=%3Fpage%3Dadminvps',
        ] as $target) {
            $_GET = ['action' => 'info', 'return_url' => $target];
            self::assertNull(vps_list_return_url());
            self::assertSame('?page=adminvps&action=info&veid=101', vps_run_redirect_path(101));
        }

        $_GET = [];
        foreach ([
            'https://admin.example/?page=adminvps&run=start&veid=101&t=old',
            'https://admin.example/?page=adminvps&action=delete2&veid=101',
            'https://admin.example/?page=cluster&action=set_maintenance_lock&lock=0',
        ] as $referer) {
            $_SERVER['HTTP_REFERER'] = $referer;
            self::assertSame('?page=adminvps&action=list', vps_run_redirect_path(101));
        }
    }

    public function testVpsSourceCaptureRemovesActionStateWithoutLosingListContext(): void
    {
        require_once dirname(__DIR__, 2) . '/lib/functions.lib.php';
        require_once dirname(__DIR__, 2) . '/lib/vps.lib.php';

        $_GET = [
            'page' => 'adminvps', 'action' => 'delete2', 'run' => 'restart',
            't' => 'old', 'return_url' => '?page=cluster',
            'limit' => '1', 'from_id' => '100', 'curpage' => '2', 'pagination' => ['100', '101'],
            'incident_policy' => 'stop', 'incident_status' => 'reported', 'user' => '2',
        ];
        $source = vps_list_source_url();
        parse_str(parse_url($source, PHP_URL_QUERY), $params);
        $expected = $_GET;
        unset($expected['run'], $expected['t'], $expected['return_url']);
        $expected['action'] = 'list';
        self::assertSame($expected, $params);
        self::assertSame($source, vps_read_return_target($source));
    }

}
