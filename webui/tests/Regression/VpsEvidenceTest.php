<?php

use PHPUnit\Framework\Attributes\PreserveGlobalState;
use PHPUnit\Framework\TestCase;

#[PreserveGlobalState(false)]
final class VpsEvidenceTest extends TestCase
{
    protected function setUp(): void
    {
        $root = dirname(__DIR__, 2);
        require_once $root . '/vendor/autoload.php';
        require_once $root . '/lib/functions.lib.php';
        require_once $root . '/lib/xtemplate.lib.php';
        require_once $root . '/forms/incident_policy.forms.php';
        require_once $root . '/forms/incidents.forms.php';
        require_once $root . '/forms/vps_evidence.forms.php';
        global $xtpl;
        $xtpl = new XTemplate($root . '/template/template.html');
        $_SESSION = ['logged_in' => true, 'is_admin' => false];
        $_GET = [];
        date_default_timezone_set('Europe/Prague');
    }

    private function row(array $values = []): array
    {
        return array_replace([
            'id' => '17:example', 'vps' => ['id' => 17, 'hostname' => '<vps>'], 'hostname' => '<vps>',
            'signal' => 'example', 'label' => '<Signal>', 'representation' => 'qualified_duration',
            'configuration_valid' => true, 'credit_us' => 1,
            'window_from' => '2026-11-24T12:00:00.000001Z', 'window_to' => '2026-11-25T12:00:00.000001Z',
            'window_seconds' => 86400, 'threshold_seconds' => 300, 'repeat_seconds' => 86400,
            'reporting_enabled' => false, 'last_incident_at' => null,
            'last_observed_at' => '2026-11-25T11:58:00.000001Z', 'observation_age_seconds' => 120.0,
            'observation_state' => 'stale', 'qualification' => 'qualified',
            'report_eligible' => false, 'report_due' => false, 'window_complete' => false,
            'measurement' => 'rtnl_latency', 'peak_unit' => 'microseconds', 'peak_value' => 1000001,
            'peak_is_lower_bound' => true, 'condition_measurement' => 'rtnl_latency',
            'condition_operator' => 'gt', 'condition_value' => 1000000, 'condition_unit' => 'microseconds',
            'user' => ['id' => 4, 'login' => '<owner>'], 'node' => ['id' => 8, 'domain_name' => '<node>'],
        ], $values);
    }

    public function testExactSubsecondValuesAndTypedPeaksKeepNoisyStatesOutOfTheView(): void
    {
        $html = $this->renderRow($this->row());
        self::assertStringContainsString('0.000001 s', $html);
        self::assertStringNotContainsString('Stale observation', $html);
        self::assertStringContainsString('RTNL latency: ≥1.000001 s', $html);
        self::assertStringContainsString('RTNL latency is greater than 1 s', $html);
        self::assertStringContainsString('2026-11-25 13:00:00', $html);
        self::assertStringContainsString('datetime="2026-11-25T12:00:00.000001Z"', $html);
        self::assertStringNotContainsString('Incomplete observations', $html);
        self::assertStringContainsString('&lt;Signal&gt;', $html);
        self::assertStringContainsString('&lt;vps&gt;', $html);
        self::assertStringNotContainsString('<owner>', $html);
        self::assertStringNotContainsString('&lt;owner&gt;', $html);
        self::assertStringNotContainsString('<node>', $html);
        self::assertStringNotContainsString('<form', $html);
        self::assertStringContainsString('vps=17', $html);
    }

    public function testFreshZeroNoDataAndUnavailableOwnershipRemainDistinct(): void
    {
        $fresh = $this->renderRow($this->row(['credit_us' => 0, 'observation_state' => 'fresh', 'qualification' => 'ineligible',
            'measurement' => null, 'peak_unit' => null, 'peak_value' => null, 'peak_is_lower_bound' => null]));
        self::assertStringContainsString('0 s', $fresh);
        self::assertStringNotContainsString('Fresh observation', $fresh);
        self::assertStringNotContainsString('Ineligible', $fresh);
        self::assertStringNotContainsString('≥', $fresh);
        self::assertStringNotContainsString('Zero recorded credit', $fresh);
        $empty = $this->renderRow($this->row(['credit_us' => 0, 'observation_state' => 'no_data']));
        self::assertStringContainsString('No observations', $empty);
        $unavailable = $this->renderRow($this->row(['credit_us' => null, 'observation_state' => 'no_data']));
        self::assertStringContainsString('Unavailable', $unavailable);
        self::assertStringContainsString('Unavailable', $unavailable);
        self::assertStringNotContainsString('Zero recorded credit', $unavailable);
        self::assertStringNotContainsString('credited duration is a lower bound', $unavailable);
    }

    public function testInvalidConfigurationNeverInventsCreditOrThresholdAndAdminReferencesEscape(): void
    {
        $_SESSION['is_admin'] = true;
        $html = $this->renderRow($this->row(['configuration_valid' => false, 'credit_us' => null,
            'window_from' => null, 'window_to' => null, 'window_seconds' => null, 'threshold_seconds' => null,
            'repeat_seconds' => null, 'report_due' => null]));
        self::assertStringContainsString('Invalid configuration', $html);
        self::assertStringContainsString('<dt>Reporting threshold</dt><dd>Unavailable</dd>', $html);
        self::assertStringContainsString('Unavailable', $html);
        self::assertStringNotContainsString('credited duration is a lower bound', $html);
        self::assertStringContainsString('?page=adminm&action=edit&id=4', $html);
        self::assertStringContainsString('?page=node&id=8', $html);
    }

    public function testRealClientUsesScopedChildAndTopLevelPaginationWithoutExtraLookups(): void
    {
        global $api, $xtpl;
        $api = $this->client();
        vps_evidence_page((object) ['id' => 17]);
        self::assertSame(['/vpses/17/evidence'], array_column($api->requests, 'path'));
        self::assertStringContainsString('vps.evidence.page', $xtpl->text('main.table'));
        $xtpl = new XTemplate(dirname(__DIR__, 2) . '/template/template.html');
        $_GET = ['offset' => '25', 'limit' => '25', 'vps' => '17', 'signal' => 'example'];
        vps_evidence_page();
        $html = $xtpl->text('main.table');
        self::assertSame(['/vpses/17/evidence', '/vps_evidence'], array_column($api->requests, 'path'));
        self::assertSame(['vps_evidence' => ['vps' => 17, 'offset' => 25, 'limit' => 25, 'signal' => 'example']], $api->requests[1]['params']);
        self::assertStringContainsString('offset=0', $html);
        self::assertStringContainsString('offset=50', $html);
        $dom = new DOMDocument();
        @$dom->loadHTML($html);
        $links = (new DOMXPath($dom))->query('//a[normalize-space()="Previous" or normalize-space()="Next"]');
        foreach ($links as $link) {
            parse_str(parse_url($link->getAttribute('href'), PHP_URL_QUERY), $query);
            self::assertSame('17', $query['vps']);
            self::assertSame('example', $query['signal']);
            self::assertSame('25', $query['limit']);
        }
        self::assertStringNotContainsString('Read at', $html);
        self::assertStringContainsString('2026-11-25 13:00:00', $html);
    }

    public function testEmptyInvalidMetadataCannotPresentACompleteEmptyOverview(): void
    {
        global $api, $xtpl;
        $api = $this->client();
        $api->rows = [];
        $api->meta['configuration_valid'] = false;
        $api->meta['unavailable_signals'] = ['example'];
        vps_evidence_page();
        $html = $xtpl->text('main.table');
        self::assertStringContainsString('Invalid configuration', $html);
        self::assertStringContainsString('Invalid configuration', $html);
        self::assertStringNotContainsString('No VPS has recorded credit above zero', $html);
    }

    public function testOldApiHidesNavigationAndReadFailureDoesNotExposePrivateDetails(): void
    {
        global $api, $xtpl;
        $api = $this->client();
        vps_evidence_sidebar();
        $xtpl->sbar_out('VPS');
        self::assertStringContainsString('vps-evidence.menu', $xtpl->text('main.sidebar'));
        self::assertSame([], $api->requests);
        $api->reject = true;
        vps_evidence_page();
        self::assertStringContainsString('Unable to load VPS issue data.', $xtpl->text('main.perex'));
        self::assertStringNotContainsString('PRIVATE', $xtpl->text('main.perex'));
        unset($api->getDescription()->resources->vps_evidence);
        self::assertNull(vps_evidence_resource());
    }

    public function testInvalidFilterAndGuestPageMakeNoEvidenceRequest(): void
    {
        global $api, $xtpl;
        $api = $this->client();
        $_GET = ['offset' => ['25']];
        vps_evidence_page();
        self::assertStringContainsString('Invalid filter value.', $xtpl->text('main.perex'));
        self::assertSame([], $api->requests);
        $_SESSION['logged_in'] = false;
        include dirname(__DIR__, 2) . '/pages/page_vps_evidence.php';
        self::assertStringContainsString('Access forbidden', $xtpl->text('main.perex'));
        self::assertSame([], $api->requests);
    }

    public function testHistoryUsesTheSameVpsAndSimpleLocalStartDatesWithNullData(): void
    {
        global $api, $xtpl;
        $api = $this->client(true);
        $_GET = ['pressure_days' => '30'];
        vps_evidence_page((object) ['id' => 17]);
        self::assertSame(['/vpses/17/evidence', '/vps_pressure_history'], array_column($api->requests, 'path'));
        self::assertSame(['vps_pressure_history' => ['vps' => 17, 'days' => 30]], $api->requests[1]['params']);
        $html = $xtpl->text('main.table');
        foreach (['Date', '>2026-11-27</time>', '>2026-11-28</time>', 'Europe/Prague', 'No recorded data', 'In progress', '0.250001 s', 'History for the current owner'] as $text) {
            self::assertStringContainsString($text, $html);
        }
        self::assertSame(1, substr_count($html, 'Time zone: Europe/Prague'));
        self::assertStringNotContainsString('&rarr;', $html);
        self::assertStringNotContainsString('History since', $html);
    }

    public function testUnavailableHistoryKeepsCurrentDataAndNeverInventsAZeroDay(): void
    {
        global $api, $xtpl;
        $api = $this->client(true);
        $api->historyMeta['available'] = false;
        vps_evidence_page((object) ['id' => 17]);
        $html = $xtpl->text('main.table');
        self::assertStringContainsString('0.000001 s', $html);
        self::assertStringContainsString('History is unavailable.', $html);
        self::assertStringNotContainsString('2026-11-27', $html);
    }

    public function testIssueFilterKeepsWireValuesAndUsesVisiblePressureNameForBothChoiceFormats(): void
    {
        global $api, $xtpl;
        foreach ([['rtnl_latency'], (object) ['rtnl_latency' => 'RTNL latency']] as $choices) {
            $api = $this->client();
            $xtpl = new XTemplate(dirname(__DIR__, 2) . '/template/template.html');
            $signal = $api->getDescription()->resources->vps_evidence->actions->index->input->parameters->signal;
            $signal->label = 'Evidence signal';
            $signal->validators = (object) ['include' => (object) ['values' => $choices]];
            vps_evidence_page();
            $html = $xtpl->text('main.table');
            $dom = new DOMDocument();
            @$dom->loadHTML($html);
            $options = (new DOMXPath($dom))->query('//select[@name="signal"]/option');
            self::assertSame('', $options->item(0)->getAttribute('value'));
            self::assertSame('rtnl_latency', $options->item(1)->getAttribute('value'));
            self::assertSame('Memory pressure', $options->item(1)->textContent);
            self::assertStringNotContainsString('Evidence signal', $html);
        }
    }

    private function renderRow(array $row): string
    {
        return implode(' ', vps_evidence_cells($row)) . vps_evidence_details($row);
    }

    public function testThresholdMeterCapsAtOneAndKeepsExactTextWhileNullHasNoMeter(): void
    {
        $html = $this->renderRow($this->row(['signal' => 'rtnl_latency', 'credit_us' => 600250000]));
        self::assertStringContainsString('Memory pressure', $html);
        self::assertStringContainsString('value="1"', $html);
        self::assertStringContainsString('600.25 s', $html);
        self::assertStringContainsString('aria-valuetext=', $html);
        self::assertStringNotContainsString('<meter', $this->renderRow($this->row(['threshold_seconds' => null])));
        self::assertStringNotContainsString('<meter', $this->renderRow($this->row(['credit_us' => null])));
    }

    public function testUnsupportedOrUnauthorizedFiltersAreNeverSilentlyDropped(): void
    {
        global $api, $xtpl;
        $api = $this->client();
        $_GET = ['user' => '4'];
        vps_evidence_page();
        self::assertSame([], $api->requests);
        self::assertStringContainsString('Invalid filter value.', $xtpl->text('main.perex'));
        $_GET = ['node' => '8'];
        unset($api->getDescription()->resources->vps_evidence->actions->index->input->parameters->node);
        vps_evidence_page();
        self::assertSame([], $api->requests);
    }

    public function testUnchangedRealGetFormOmitsOnlyTheResourceSelectSentinels(): void
    {
        global $api, $xtpl;
        foreach ([false, true] as $admin) {
            $_SESSION['is_admin'] = $admin;
            $_GET = [];
            $api = $this->client(false, true);
            $xtpl = new XTemplate(dirname(__DIR__, 2) . '/template/template.html');
            vps_evidence_page();
            $dom = new DOMDocument();
            @$dom->loadHTML($xtpl->text('main.table'));
            $xpath = new DOMXPath($dom);
            $form = $xpath->query('//form[.//input[@name="page" and @value="vps_evidence"]]')->item(0);
            self::assertNotNull($form);
            self::assertSame('get', strtolower($form->getAttribute('method')));
            $controls = [];
            foreach ($xpath->query('.//input[@name and not(@disabled) and not(@type="submit")]', $form) as $input) {
                $controls[$input->getAttribute('name')] = $input->getAttribute('value');
            }
            foreach ($xpath->query('.//select[@name and not(@disabled)]', $form) as $select) {
                $options = $xpath->query('.//option[@selected]', $select);
                $option = $options->length ? $options->item(0) : $xpath->query('.//option', $select)->item(0);
                $controls[$select->getAttribute('name')] = $option->getAttribute('value');
            }
            foreach (['node', 'location', 'environment'] as $name) {
                self::assertSame('0', $controls[$name]);
            }
            parse_str(http_build_query($controls), $_GET);
            $api->requests = [];
            $xtpl = new XTemplate(dirname(__DIR__, 2) . '/template/template.html');
            vps_evidence_page();
            self::assertStringNotContainsString('Invalid filter value.', $xtpl->text('main.perex'));
            self::assertSame('/vps_evidence', $api->requests[0]['path']);
            self::assertSame(['vps_evidence' => ['limit' => 25]], $api->requests[0]['params']);
        }
    }

    public function testMixedFiltersStayStrictAfterNormalizingReferenceAllChoices(): void
    {
        $_SESSION['is_admin'] = true;
        $_GET = ['user' => '4', 'vps' => '17', 'node' => '0', 'location' => '8', 'environment' => '0', 'offset' => '0', 'limit' => '25'];
        self::assertSame(['user' => 4, 'vps' => 17, 'location' => 8, 'offset' => 0, 'limit' => 25], vps_evidence_params());
        foreach ([['vps' => '0'], ['user' => '0'], ['node' => ['0']], ['node' => '-1'], ['node' => '00'], ['node' => ' 0'], ['limit' => '101']] as $invalid) {
            $_GET = $invalid;
            try {
                vps_evidence_params();
                self::fail('Malformed input was accepted');
            } catch (InvalidArgumentException) {
                self::assertTrue(true);
            }
        }
        $_GET = ['node' => '0'];
        $this->expectException(InvalidArgumentException::class);
        vps_evidence_params((object) []);
    }

    public function testDetailsUseOneFollowingFullWidthRowForBothRolesWithoutSelfLinks(): void
    {
        global $api, $xtpl;
        foreach ([false => 5, true => 7] as $admin => $columns) {
            $_SESSION['is_admin'] = (bool) $admin;
            $api = $this->client();
            $xtpl = new XTemplate(dirname(__DIR__, 2) . '/template/template.html');
            vps_evidence_page((object) ['id' => 17]);
            $html = $xtpl->text('main.table');
            $dom = new DOMDocument();
            @$dom->loadHTML($html);
            $xpath = new DOMXPath($dom);
            self::assertSame(1, $xpath->query('//tr[contains(@class,"vps-evidence-details-row")]/td[@colspan="' . $columns . '"]/details/summary[normalize-space()="Details"]')->length);
            self::assertSame(1, $xpath->query('//details')->length);
            self::assertSame(0, $xpath->query('//a[contains(@href,"action=evidence")]')->length);
            self::assertStringContainsString('vps=17', $html);
            self::assertStringNotContainsString('Read at', $html);
            self::assertSame(0, $xpath->query('//th[normalize-space()="Observation"]')->length);
        }
    }

    public function testMeterChangesFromWarningToDangerAtEightyPercentAndNeverInventsNoDataBar(): void
    {
        foreach ([239700000 => 'warning', 240000000 => 'danger', 600000000 => 'danger'] as $credit => $color) {
            $html = vps_evidence_threshold($this->row(['credit_us' => $credit]));
            self::assertStringContainsString('class="vps-evidence-meter ' . $color . '"', $html);
            self::assertStringContainsString(incident_evidence_seconds($credit) . ' s recorded / 300 s threshold', $html);
        }
        self::assertStringNotContainsString('<meter', vps_evidence_threshold($this->row(['credit_us' => 0, 'observation_state' => 'no_data'])));
    }

    public function testReportingThresholdShowsExactCurrentValueAndLimitWithExistingMeterSemantics(): void
    {
        foreach ([0 => '0/300 s', 1 => '0.000001/300 s', 239700000 => '239.7/300 s', 240000000 => '240/300 s', 600250000 => '600.25/300 s'] as $credit => $visible) {
            $html = vps_evidence_threshold($this->row(['credit_us' => $credit]));
            self::assertStringContainsString('<br>' . $visible, $html);
            self::assertStringContainsString(incident_evidence_seconds($credit) . ' s recorded / 300 s threshold; Last 1 day', $html);
            self::assertStringContainsString('<dt>Reporting threshold</dt><dd>' . $visible . '</dd>', vps_evidence_details($this->row(['credit_us' => $credit])));
        }
        $empty = vps_evidence_threshold($this->row(['credit_us' => 0, 'observation_state' => 'no_data']));
        self::assertSame('0/300 s', $empty);
        self::assertStringContainsString('No observations', vps_evidence_recorded_time($this->row(['credit_us' => 0, 'observation_state' => 'no_data'])));
        foreach ([['credit_us' => null], ['threshold_seconds' => null], ['threshold_seconds' => 0], ['configuration_valid' => false]] as $invalid) {
            self::assertSame('Unavailable', vps_evidence_threshold($this->row($invalid)));
        }
    }

    public function testVpsSidebarUsesTheNeighboringListIconAndCapabilityGate(): void
    {
        global $api, $xtpl;
        $api = $this->client();
        vps_evidence_sidebar();
        $xtpl->sbar_out('VPS');
        $dom = new DOMDocument();
        @$dom->loadHTML($xtpl->text('main.sidebar'));
        $xpath = new DOMXPath($dom);
        self::assertSame(1, $xpath->query('//a[@href="?page=vps_evidence"]/img[@src="template/icons/vps_ip_list.png" and @title="VPS issues"]')->length);
        self::assertSame(1, $xpath->query('//*[@data-vpsadmin-doc-id="vps-evidence.menu"]')->length);
        unset($api->getDescription()->resources->vps_evidence);
        $xtpl = new XTemplate(dirname(__DIR__, 2) . '/template/template.html');
        vps_evidence_sidebar();
        $xtpl->sbar_out('VPS');
        self::assertStringNotContainsString('?page=vps_evidence', $xtpl->text('main.sidebar'));
    }

    public function testClusterSidebarLinksToTheAuthorizedFleetWithoutPlacementOrOwnerFilters(): void
    {
        require_once dirname(__DIR__, 2) . '/forms/cluster.forms.php';
        global $api, $xtpl;
        $_SESSION['is_admin'] = true;
        $_SERVER['REQUEST_URI'] = '?page=cluster';
        $api = new class ($this->client()->vps_evidence) {
            public $cluster;
            public function __construct(public $vps_evidence)
            {
                $this->cluster = new class {
                    public function full_stats(): array
                    {
                        return array_fill_keys(explode(' ', 'nodes_online node_count vps_running vps_stopped vps_suspended vps_deleted vps_count user_active user_suspended user_deleted user_count ipv4_used ipv4_count'), 0);
                    }
                };
            }
            public function __get($name)
            {
                return null;
            }
        };
        cluster_header();
        $xtpl->sbar_out('Manage Cluster');
        $dom = new DOMDocument();
        @$dom->loadHTML($xtpl->text('main.sidebar'));
        $xpath = new DOMXPath($dom);
        self::assertSame(1, $xpath->query('//a[@href="?page=vps_evidence" and normalize-space()="VPS issues"]')->length);
        self::assertSame(0, $xpath->query('//a[@href="?page=vps_evidence"]/img')->length);
    }

    public function testTimestampsUseTheOrdinaryAccountTimezoneFormatterAcrossDstAndUtcMidnight(): void
    {
        foreach ([
            ['2026-03-29T00:00:00Z', '2026-03-29 01:00:00'],
            ['2026-03-30T00:00:00Z', '2026-03-30 02:00:00'],
            ['2026-10-25T00:00:00Z', '2026-10-25 02:00:00'],
            ['2026-10-26T00:00:00Z', '2026-10-26 01:00:00'],
        ] as [$wire, $visible]) {
            self::assertStringContainsString($visible, vps_evidence_date($wire));
            self::assertStringContainsString('datetime="' . $wire . '"', vps_evidence_date($wire));
        }
        date_default_timezone_set('America/New_York');
        self::assertStringContainsString('2026-03-28 20:00:00', vps_evidence_date('2026-03-29T00:00:00Z'));
    }

    public function testHistoryDatesUseTheLocalUtcBucketStartAcrossDstWithoutRebinning(): void
    {
        global $api, $xtpl;
        foreach ([
            'Europe/Prague' => ['2026-03-29', '2026-03-30', '2026-10-25', '2026-10-26'],
            'America/New_York' => ['2026-03-28', '2026-03-29', '2026-10-24', '2026-10-25'],
        ] as $zone => $dates) {
            date_default_timezone_set($zone);
            $api = $this->client(true);
            $api->historyRows = [];
            foreach (['2026-03-29', '2026-03-30', '2026-10-25', '2026-10-26'] as $index => $day) {
                $from = $day . 'T00:00:00Z';
                $api->historyRows[] = ['id' => $day, 'from_at' => $from,
                    'to_at' => (new DateTimeImmutable($from))->modify('+1 day')->format('Y-m-d\TH:i:s\Z'),
                    'recorded_us' => $index === 3 ? 250001 : null, 'partial_day' => $index === 3];
            }
            $wireRows = $api->historyRows;
            foreach (['7', '30'] as $days) {
                $_GET = ['pressure_days' => $days];
                $api->requests = [];
                $xtpl = new XTemplate(dirname(__DIR__, 2) . '/template/template.html');
                vps_evidence_page((object) ['id' => 17]);
                $dom = new DOMDocument();
                @$dom->loadHTML($xtpl->text('main.table'));
                $xpath = new DOMXPath($dom);
                $times = $xpath->query('//table[tr/th/span[normalize-space()="Date"]]//time');
                self::assertSame(4, $times->length);
                foreach ($times as $index => $time) {
                    self::assertSame($dates[$index], $time->textContent);
                    self::assertSame($wireRows[$index]['from_at'], $time->getAttribute('datetime'));
                }
                self::assertSame(['vps_pressure_history' => ['vps' => 17, 'days' => (int) $days]], $api->requests[1]['params']);
                self::assertSame($wireRows, $api->historyRows);
                self::assertSame(1, substr_count($xtpl->text('main.table'), 'Time zone: ' . $zone));
                self::assertStringNotContainsString('&rarr;', $xtpl->text('main.table'));
                self::assertStringContainsString('In progress', $xtpl->text('main.table'));
                self::assertStringContainsString('No recorded data', $xtpl->text('main.table'));
            }
        }
    }

    public function testCzechTimestampsReuseTheOrdinaryFormatterAndIssueStatusTranslation(): void
    {
        $locale = setlocale(LC_MESSAGES, 0);
        $domain = textdomain(null);
        $language = getenv('LANGUAGE');
        try {
            self::assertNotFalse(setlocale(LC_MESSAGES, 'en_US.utf8'));
            putenv('LANGUAGE=cs_CZ.utf8');
            bindtextdomain('vpsAdmin', dirname(__DIR__, 2) . '/lang/locale');
            bind_textdomain_codeset('vpsAdmin', 'UTF-8');
            textdomain('vpsAdmin');
            $html = vps_evidence_date('2026-03-29T00:00:00.000001Z');
            self::assertSame('2026-03-29 01:00:00', strip_tags($html));
            self::assertStringContainsString('datetime="2026-03-29T00:00:00.000001Z"', $html);
            self::assertSame('Status problému', _('Issue status'));
        } finally {
            setlocale(LC_MESSAGES, $locale);
            textdomain($domain);
            putenv($language === false ? 'LANGUAGE' : 'LANGUAGE=' . $language);
        }
    }

    private function client(bool $history = false, bool $resourceFilters = false): \HaveAPI\Client
    {
        $client = new class ('https://api.example') extends \HaveAPI\Client {
            public array $requests = [];
            public array $rows = [];
            public array $meta = ['total_count' => 51, 'offset' => 25, 'limit' => 25, 'next_offset' => 50,
                'read_at' => '2026-11-25T12:00:00.000001Z', 'configuration_valid' => true, 'unavailable_signals' => []];
            public bool $reject = false;
            public array $historyRows = [];
            public array $referenceRows = [];
            public array $historyMeta = ['available' => true, 'timezone' => 'UTC', 'total_recorded_us' => 250001, 'ownership_limited' => true];

            protected function sendRequest($request, $action = null, $params = [])
            {
                $this->requests[] = ['path' => $action->path(), 'params' => $params];
                $history = $action->path() === '/vps_pressure_history';
                $rows = $this->referenceRows[$action->path()] ?? ($history ? $this->historyRows : $this->rows);
                return (object) ['code' => 200, 'body' => (object) ['status' => !$this->reject,
                    'message' => 'PRIVATE API failure', 'errors' => (object) [], 'response' => (object) [
                        $action->getNamespace('output') => array_map(static fn($row) => (object) $row, $rows),
                        '_meta' => (object) ($history ? $this->historyMeta : $this->meta),
                    ],
                ]];
            }
        };
        $parameters = static fn($fields) => (object) array_map(static fn($type) => (object) ['type' => $type, 'nullable' => true, 'label' => '', 'description' => ''], $fields);
        $fields = array_fill_keys(array_keys($this->row()), 'Custom');
        $fields['credit_us'] = 'Integer';
        $action = static fn($path, $namespace) => (object) [
            'aliases' => [], 'blocking' => false, 'method' => 'GET', 'path' => $path,
            'input' => (object) ['layout' => 'object', 'namespace' => $namespace,
                'parameters' => $parameters(['vps' => 'Integer', 'offset' => 'Integer', 'limit' => 'Integer', 'signal' => 'String', 'node' => 'Integer', 'location' => 'Integer', 'environment' => 'Integer', 'user' => 'Integer'])],
            'output' => (object) ['layout' => 'object_list', 'namespace' => $namespace, 'parameters' => $parameters($fields)],
            'meta' => (object) [],
        ];
        $resource = static fn($path, $namespace) => (object) ['resources' => (object) [],
            'actions' => (object) ['index' => $action($path, $namespace)]];
        $client->setDescription((object) ['authentication' => (object) [], 'meta' => (object) ['namespace' => '_meta'],
            'resources' => (object) [
                'vps_evidence' => $resource('/vps_evidence', 'vps_evidence'),
                'vps' => (object) ['actions' => (object) [], 'resources' => (object) [
                    'evidence' => $resource('/vpses/{vps_id}/evidence', 'evidence'),
                ]],
            ],
        ]);
        if ($resourceFilters) {
            foreach (['node' => ['nodes', 'domain_name'], 'location' => ['locations', 'label'], 'environment' => ['environments', 'label']] as $name => [$path, $label]) {
                $r = $resource('/' . $path, $path);
                $r->actions->index->output->parameters = $parameters(['id' => 'Integer', $label => 'String']);
                $client->getDescription()->resources->{$name} = $r;
                $client->referenceRows['/' . $path] = [['id' => 8, $label => 'Example']];
                $input = $client->getDescription()->resources->vps_evidence->actions->index->input->parameters;
                $input->{$name} = (object) ['type' => 'Resource', 'nullable' => true, 'label' => $name, 'description' => '',
                    'resource' => [$name], 'value_id' => 'id', 'value_label' => $label];
            }
        }
        if ($history) {
            $r = $resource('/vps_pressure_history', 'vps_pressure_history');
            $r->actions->index->input->parameters = $parameters(['vps' => 'Integer', 'days' => 'Integer']);
            $r->actions->index->output->parameters = $parameters(['id' => 'String', 'from_at' => 'Custom', 'to_at' => 'Custom', 'recorded_us' => 'Integer', 'partial_day' => 'Boolean']);
            $client->getDescription()->resources->vps_pressure_history = $r;
            $client->historyRows = [
                ['id' => '2026-11-27', 'from_at' => '2026-11-27T00:00:00Z', 'to_at' => '2026-11-28T00:00:00Z', 'recorded_us' => null, 'partial_day' => false],
                ['id' => '2026-11-28', 'from_at' => '2026-11-28T00:00:00Z', 'to_at' => '2026-11-29T00:00:00Z', 'recorded_us' => 250001, 'partial_day' => true],
            ];
        }
        $client->rows = [$this->row()];
        return $client;
    }
}
