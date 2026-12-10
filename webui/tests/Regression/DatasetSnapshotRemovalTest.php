<?php

use PHPUnit\Framework\Attributes\PreserveGlobalState;
use PHPUnit\Framework\TestCase;

#[PreserveGlobalState(false)]
final class DatasetSnapshotRemovalTest extends TestCase
{
    protected function setUp(): void
    {
        $root = dirname(__DIR__, 2);
        require_once $root . '/vendor/autoload.php';
        require_once $root . '/lib/functions.lib.php';
        require_once $root . '/lib/security.lib.php';
        require_once $root . '/lib/xtemplate.lib.php';
        require_once $root . '/forms/dataset.forms.php';
        $_SESSION = ['logged_in' => true, 'is_admin' => true, 'csrf_base' => 'removal-test', 'user' => ['id' => 99]];
        $_GET = ['action' => 'remove_snapshots', 'id' => '7', 'return' => '?page=backup'];
        $_POST = [];
        $_SERVER['REQUEST_METHOD'] = 'GET';
        $GLOBALS['xtpl'] = new XTemplate($root . '/template/template.html');
        $GLOBALS['api'] = self::client();
    }

    public function testCapabilityRequiresAdministratorBothActionsAndCompleteInputsAndOutputs(): void
    {
        global $api;
        self::assertTrue(dataset_snapshot_removal_available());
        $_SESSION['is_admin'] = false;
        self::assertFalse(dataset_snapshot_removal_available());
        $_SESSION['is_admin'] = true;
        unset($api->getDescription()->resources->dataset->actions->preview_snapshot_removal->output->parameters->dataset_name);
        self::assertFalse(dataset_snapshot_removal_available());
        $api = self::client();
        unset($api->getDescription()->resources->dataset->actions->remove_snapshots->input->parameters->manifest_digest);
        self::assertFalse(dataset_snapshot_removal_available());
        $api = self::client();
        $api->getDescription()->resources->dataset->actions->remove_snapshots->method = 'GET';
        self::assertFalse(dataset_snapshot_removal_available());
        foreach (['layout', 'namespace', 'created_at', 'label', 'metadata', 'blocking', 'old_api'] as $case) {
            $api = self::client();
            $preview = $api->getDescription()->resources->dataset->actions->preview_snapshot_removal;
            if ($case === 'layout') {
                $preview->output->layout = 'hash';
            } elseif ($case === 'namespace') {
                $preview->output->namespace = 'dataset';
            } elseif (in_array($case, ['created_at', 'label'], true)) {
                $preview->output->parameters->{$case}->nullable = false;
            } elseif ($case === 'metadata') {
                unset($preview->meta->global->output->parameters->plans_to_disable);
            } elseif ($case === 'blocking') {
                $preview->blocking = true;
            } else {
                $preview->output = (object) ['layout' => 'hash', 'namespace' => 'dataset', 'parameters' => (object) ['manifest' => (object) ['type' => 'Custom']]];
            }
            self::assertFalse(dataset_snapshot_removal_available(), $case);
        }

    }

    public function testFreshHintsDoNotOptIntoScopeAndDisablePlansStartsChecked(): void
    {
        global $xtpl;
        $_GET += ['recursive' => '1', 'disable_plans' => '0', 'phase' => 'remove', 'confirm' => '1'];
        dataset_snapshot_removal_page();
        $html = $xtpl->text('main.table');
        self::assertDoesNotMatchRegularExpression('/name="recursive"[^>]*checked/', $html);
        self::assertMatchesRegularExpression('/name="disable_plans"[^>]*checked/', $html);
        self::assertStringNotContainsString('name="confirm"', $html);
        self::assertSame([], $GLOBALS['api']->requests);
    }

    public function testCzechCatalogRendersOptionsReviewAndFinalConfirmation(): void
    {
        // LANGUAGE selects the actual compiled catalog without requiring a Czech
        // system locale on the developer machine. Production locale selection is unchanged.
        putenv('LANGUAGE=cs_CZ.utf8');
        setlocale(LC_ALL, 'en_US.utf8');
        bindtextdomain('vpsAdmin', dirname(__DIR__, 2) . '/lang/locale');
        bind_textdomain_codeset('vpsAdmin', 'UTF-8');
        textdomain('vpsAdmin');
        dataset_snapshot_removal_options_form(7, '');
        self::assertStringContainsString('Zobrazit náhled odstranění snapshotů', $GLOBALS['xtpl']->text('main.table'));
        $this->previewPost();
        self::assertStringContainsString('Potvrzuji kontrolu seznamu snapshotů.', $GLOBALS['xtpl']->text('main.table'));
        self::assertStringContainsString('Změnit volby', $GLOBALS['xtpl']->text('main.table'));
        self::assertStringContainsString('Rozsah:', $GLOBALS['xtpl']->text('main.table'));
        self::assertStringContainsString('Pouze tento dataset', $GLOBALS['xtpl']->text('main.table'));
        self::assertStringContainsString('Snapshoty k odstranění: 2', $GLOBALS['xtpl']->text('main.table'));
        $this->stagePost('continue', ['acknowledge' => '1']);
        self::assertStringContainsString('Trvale odstranit tyto snapshoty?', $GLOBALS['xtpl']->text('main.table'));
        self::assertStringContainsString('Odstranit snapshoty a zálohy', $GLOBALS['xtpl']->text('main.table'));
        self::assertStringContainsString('Zpět na kontrolu', $GLOBALS['xtpl']->text('main.table'));
    }

    public function testCompleteLogicalListKeepsDistinctIdsAndEscapesNamesInOneTable(): void
    {
        $p = self::preview();
        $p['snapshots'][0]['created_at'] = '2026-12-10T01:00:02Z';
        $p['snapshots'][1]['created_at'] = '2026-12-10T01:00:45Z';
        for ($i = 100; $i < 135; $i++) {
            $p['snapshots'][] = ['id' => $i, 'dataset_id' => 7, 'dataset_name' => '<script>', 'label' => '<img>', 'created_at' => null];
        }
        $p = dataset_snapshot_removal_validate($p, 7, ['recursive' => false, 'disable_plans' => true]);
        dataset_snapshot_removal_review_form(['dataset' => 7, 'preview' => $p, 'options' => ['recursive' => false, 'disable_plans' => true], 'stage' => 'review', 'nonce' => 'test'], '');
        $html = $GLOBALS['xtpl']->text('main.table');
        self::assertStringContainsString('title="Snapshot #134">-</span>', $html);
        self::assertStringContainsString('title="Dataset #7">&lt;script&gt;</span>', $html);
        self::assertStringContainsString('&lt;img&gt;', $html);
        self::assertStringNotContainsString('<script>', $html);
        self::assertStringContainsString('title="Snapshot #11">2026-12-10 01:00</span>', $html);
        self::assertStringContainsString('title="Snapshot #12">2026-12-10 01:00</span>', $html);
        self::assertStringNotContainsString('same-snapshot', $html);
        self::assertStringNotContainsString('(#', $html);
        self::assertStringContainsString('Snapshots to remove: 37', $html);
        self::assertStringNotContainsString('; Datasets:', $html);
        self::assertStringContainsString('name="acknowledge"', $html);
        self::assertStringNotContainsString('name="confirm"', $html);
        $document = new DOMDocument();
        $old = libxml_use_internal_errors(true);
        $document->loadHTML($html);
        libxml_clear_errors();
        libxml_use_internal_errors($old);
        $xpath = new DOMXPath($document);
        self::assertSame(1, $xpath->query('//table[.//th[normalize-space(.)="Snapshot"]]')->length);
        self::assertSame(3, $xpath->query('//table[.//th[normalize-space(.)="Snapshot"]]//th')->length);
        self::assertSame(38, $xpath->query('//table[.//th[normalize-space(.)="Snapshot"]]//tr')->length);
        foreach (['Pool copies', 'Snapshot locations', 'Dataset trees', 'Dataset branches', 'Branch membership', 'Origin membership', 'History'] as $hidden) {
            self::assertStringNotContainsString($hidden, $html);
        }
    }

    public function testRecursiveRowsNeedNoRootRowAndDoNotReconstructEmptyDatasetNames(): void
    {
        $options = ['recursive' => true, 'disable_plans' => false];
        $p = self::preview($options);
        $p['snapshots'] = [['id' => 13, 'dataset_id' => 8, 'dataset_name' => '0', 'label' => null, 'created_at' => null]];
        $p = dataset_snapshot_removal_validate($p, 7, $options);
        dataset_snapshot_removal_review_form(['dataset' => 7, 'preview' => $p, 'options' => $options, 'stage' => 'review', 'nonce' => 'test'], '');
        $html = $GLOBALS['xtpl']->text('main.table');
        self::assertStringContainsString('title="Dataset #8">0</span>', $html);
        self::assertStringContainsString('title="Snapshot #13">-</span>', $html);
        self::assertStringContainsString('title="Dataset #7">This dataset and its subdatasets</span>', $html);
        self::assertStringNotContainsString('Selected datasets', $html);
        self::assertStringNotContainsString('(#', $html);
        self::assertStringContainsString('Snapshots to remove: 1', $html);
        self::assertStringContainsString('Backup plans remain enabled. They may create new snapshots and backups; the next backup may take longer.', $html);
        self::assertSame([], $GLOBALS['api']->requests, 'Rendering never fetches scope or dataset associations');
    }

    public function testMissingInvalidOrIncompleteRowsAndMetadataNeverReachReview(): void
    {
        $cases = [];
        foreach (['id', 'dataset_id', 'dataset_name', 'created_at', 'label'] as $field) {
            $p = self::preview();
            unset($p['snapshots'][0][$field]);
            $cases[] = $p;
        }
        foreach (['manifest_digest', 'plans_to_disable'] as $field) {
            $p = self::preview();
            unset($p['meta'][$field]);
            $cases[] = $p;
        }
        foreach (['v1:', 'v2:', 'v4:', 'V3:', ''] as $prefix) {
            $p = self::preview();
            $p['meta']['manifest_digest'] = $prefix . str_repeat('a', 64);
            $cases[] = $p;
        }
        foreach ([-1, '1', null, false, 1.5] as $effect) {
            $p = self::preview();
            $p['meta']['plans_to_disable'] = $effect;
            $cases[] = $p;
        }
        foreach (['id' => 0, 'dataset_id' => 999, 'dataset_name' => 7, 'label' => [], 'created_at' => 'not-a-date'] as $field => $value) {
            $p = self::preview();
            $p['snapshots'][0][$field] = $value;
            $cases[] = $p;
        }
        foreach (['2026-02-30T00:00:00Z', '2026-12-10T00:00:00+02:00'] as $date) {
            $p = self::preview();
            $p['snapshots'][0]['created_at'] = $date;
            $cases[] = $p;
        }
        $p = self::preview();
        $p['snapshots'][] = $p['snapshots'][0];
        $cases[] = $p;
        $p = self::preview();
        $p['snapshots'] = array_reverse($p['snapshots']);
        $cases[] = $p;
        $p = self::preview();
        $p['snapshots'][1]['dataset_name'] = 'different';
        $cases[] = $p;
        $p = self::preview();
        $p['snapshots'][0]['history_id'] = 1;
        $cases[] = $p;
        $p = self::preview();
        $p['snapshots'] = (object) [];
        $cases[] = $p;
        $p = self::preview();
        $p['snapshots'] = [1 => $p['snapshots'][0]];
        $cases[] = $p;
        $p = self::preview();
        $p['meta'] = null;
        $cases[] = $p;
        foreach ($cases as $p) {
            try {
                dataset_snapshot_removal_validate($p, 7, ['recursive' => false, 'disable_plans' => true]);
                self::fail('Incomplete snapshot list accepted');
            } catch (UnexpectedValueException $e) {
                self::assertStringContainsString('snapshot list', $e->getMessage());
            }
        }
        $this->expectException(UnexpectedValueException::class);
        dataset_snapshot_removal_validate(self::preview(), 7, ['recursive' => false, 'disable_plans' => false]);
    }

    public function testNormalResponseListAndMetadataExtensionsRemainTogetherInSavedContext(): void
    {
        $preview = self::preview();
        $preview['meta']['extension'] = ['preserve' => true];
        $GLOBALS['api']->preview = $preview;
        $this->previewPost();
        $state = $_SESSION['dataset_snapshot_removal'];
        self::assertSame(7, $state['dataset']);
        self::assertSame(['recursive' => false, 'disable_plans' => true], $state['options']);
        self::assertSame($preview['snapshots'], $state['preview']['snapshots']);
        self::assertSame(['preserve' => true], $state['preview']['meta']['extension']);
        self::assertSame([7], $state['preview']['meta']['path_params']);
        self::assertSame('v3:' . str_repeat('a', 64), $state['preview']['meta']['manifest_digest']);
        self::assertCount(1, $GLOBALS['api']->requests);
        self::assertSame(['recursive' => false, 'disable_plans' => true], $GLOBALS['api']->requests[0]['params']);
    }

    public function testMissingWireListOrMetadataUsesOrdinaryFeedbackWithoutReview(): void
    {
        foreach ([['snapshots' => []], ['_meta' => (object) []],
            ['snapshots' => [], '_meta' => (object) ['manifest_digest' => 'v3:' . str_repeat('a', 64)]],
            ['dataset' => (object) ['manifest_version' => 2, 'manifest_digest' => 'v2:' . str_repeat('a', 64), 'manifest' => (object) []]],
        ] as $response) {
            $this->setUp();
            $GLOBALS['api']->previewResponse = (object) $response;
            $this->previewPost();
            self::assertArrayNotHasKey('dataset_snapshot_removal', $_SESSION);
            self::assertCount(1, $GLOBALS['api']->requests);
            self::assertStringContainsString('snapshot list is incomplete or uses an unsupported format', $GLOBALS['xtpl']->text('main.perex'));
            self::assertStringNotContainsString('name="acknowledge"', $GLOBALS['xtpl']->text('main.table'));
        }
    }

    public function testSavedV2ReviewIsClearedBeforeGetContinueOrFinalWithoutChangingOtherSessionState(): void
    {
        foreach (['get', 'continue', 'remove'] as $phase) {
            $this->setUp();
            $this->previewPost();
            if ($phase === 'remove') {
                $this->stagePost('continue', ['acknowledge' => '1']);
            }
            $_SESSION['dataset_snapshot_removal']['preview'] = ['manifest_version' => 2,
                'manifest_digest' => 'v2:' . str_repeat('a', 64), 'manifest' => []];
            $_SESSION['unrelated_preference'] = 'preserve';
            $before = count($GLOBALS['api']->requests);
            if ($phase === 'get') {
                $_SERVER['REQUEST_METHOD'] = 'GET';
                $this->page();
            } else {
                $this->stagePost($phase, ['acknowledge' => '1', 'confirm' => '1']);
            }
            self::assertCount($before, $GLOBALS['api']->requests);
            self::assertArrayNotHasKey('dataset_snapshot_removal', $_SESSION);
            self::assertSame('preserve', $_SESSION['unrelated_preference']);
            self::assertSame(99, $_SESSION['user']['id']);
            self::assertStringContainsString('snapshot list is incomplete or uses an unsupported format', $GLOBALS['xtpl']->text('main.perex'));
            self::assertStringNotContainsString('name="acknowledge"', $GLOBALS['xtpl']->text('main.table'));
            self::assertStringNotContainsString('name="confirm"', $GLOBALS['xtpl']->text('main.table'));
        }
    }

    public function testPreviewAndFirstConfirmationCannotRemoveAndFinalRequiresFreshConfirmation(): void
    {
        $this->previewPost();
        self::assertSame('review', $_SESSION['dataset_snapshot_removal']['stage']);
        self::assertSame(['dataset.preview_snapshot_removal'], array_column($GLOBALS['api']->requests, 'action'));
        $this->assertActionRow(['change_options', '']);
        $this->stagePost('continue', ['acknowledge' => '1']);
        self::assertSame('final', $_SESSION['dataset_snapshot_removal']['stage']);
        self::assertCount(1, $GLOBALS['api']->requests);
        self::assertStringContainsString('name="confirm"', $GLOBALS['xtpl']->text('main.table'));
        self::assertStringNotContainsString('type="checkbox" id="snapshot-removal-confirm"', $GLOBALS['xtpl']->text('main.table'));
        self::assertStringContainsString('button type="submit" name="confirm" value="1" class="button"', $GLOBALS['xtpl']->text('main.table'));
        $this->assertActionRow(['change_options', 'return_review', 'confirm']);
        $this->stagePost('remove');
        self::assertArrayNotHasKey('dataset_snapshot_removal', $_SESSION);
        self::assertCount(1, $GLOBALS['api']->requests);
    }

    private function assertActionRow(array $names): void
    {
        $document = new DOMDocument();
        $old = libxml_use_internal_errors(true);
        $document->loadHTML($GLOBALS['xtpl']->text('main.table'));
        libxml_clear_errors();
        libxml_use_internal_errors($old);
        $xpath = new DOMXPath($document);
        $controls = $xpath->query('//form//button[@type="submit"] | //form//input[@type="submit"]');
        self::assertCount(count($names), $controls);
        $cell = $controls->item(0)->parentNode;
        foreach ($controls as $i => $control) {
            self::assertTrue($cell->isSameNode($control->parentNode), 'All actions share one existing table cell and row');
            self::assertSame($names[$i], $control->getAttribute('name'));
            self::assertSame('button', $control->getAttribute('class'));
            self::assertSame(in_array($names[$i], ['change_options', 'return_review'], true), $control->hasAttribute('formnovalidate'));
            if ($names[$i] !== '') {
                self::assertSame('1', $control->getAttribute('value'));
            }
        }
    }

    public function testDirectFinalAndOptionsPrincipalOrDigestDriftCannotSubmit(): void
    {
        foreach (['direct', 'options', 'principal', 'dataset', 'digest'] as $case) {
            $this->setUp();
            if ($case !== 'direct') {
                $this->previewPost();
                $this->stagePost('continue', ['acknowledge' => '1']);
            }
            $before = count($GLOBALS['api']->requests);
            if ($case === 'principal') {
                $_SESSION['user']['id'] = 100;
            }
            if ($case === 'dataset') {
                $_GET['id'] = '8';
            }
            $extra = ['confirm' => '1'];
            if ($case === 'options') {
                $extra['disable_plans'] = '0';
            }
            if ($case === 'digest') {
                $extra['manifest_digest'] = 'v3:' . str_repeat('f', 64);
            }
            $this->stagePost('remove', $extra);
            self::assertCount($before, $GLOBALS['api']->requests);
            self::assertArrayNotHasKey('dataset_snapshot_removal', $_SESSION);
        }
    }

    public function testBackFromFinalReturnsToSameInventoryWithoutRemoval(): void
    {
        $this->previewPost();
        $digest = $_SESSION['dataset_snapshot_removal']['preview']['meta']['manifest_digest'];
        $this->stagePost('continue', ['acknowledge' => '1']);
        $this->stagePost('remove', ['return_review' => '1']);
        self::assertSame('review', $_SESSION['dataset_snapshot_removal']['stage']);
        self::assertSame($digest, $_SESSION['dataset_snapshot_removal']['preview']['meta']['manifest_digest']);
        self::assertCount(1, $GLOBALS['api']->requests);
    }

    public function testChangingOptionsDiscardsBothConfirmationsBeforeAnyOptionCanBeEdited(): void
    {
        $this->previewPost(['disable_plans' => '0']);
        self::assertStringNotContainsString('type="checkbox" name="disable_plans"', $GLOBALS['xtpl']->text('main.table'));
        $this->stagePost('continue', ['acknowledge' => '1']);
        $this->stagePost('remove', ['change_options' => '1']);
        self::assertArrayNotHasKey('dataset_snapshot_removal', $_SESSION);
        $html = $GLOBALS['xtpl']->text('main.table');
        self::assertStringContainsString('name="disable_plans"', $html);
        self::assertDoesNotMatchRegularExpression('/name="disable_plans"[^>]*checked/', $html);
        self::assertStringNotContainsString('name="confirm"', $html);
        self::assertCount(1, $GLOBALS['api']->requests);
    }

    public function testStaleRejectionClearsBothStagesAndRetainsOptionsWithoutRetry(): void
    {
        $this->previewPost(['disable_plans' => '0']);
        $this->stagePost('continue', ['acknowledge' => '1']);
        $GLOBALS['api']->remove = ['status' => false, 'message' => 'Localized error', 'errors' => (object) ['manifest_digest' => ['stale_preview']]];
        $this->stagePost('remove', ['confirm' => '1']);
        self::assertArrayNotHasKey('dataset_snapshot_removal', $_SESSION);
        self::assertCount(2, $GLOBALS['api']->requests);
        self::assertStringContainsString('The review is no longer current', $GLOBALS['xtpl']->text('main.perex'));
        self::assertStringNotContainsString('stale_preview', $GLOBALS['xtpl']->text('main.perex'));
        self::assertDoesNotMatchRegularExpression('/name="disable_plans"[^>]*checked/', $GLOBALS['xtpl']->text('main.table'));
    }

    public function testUnknownReceiptConsumesProgressionAndNeverReplays(): void
    {
        $this->previewPost();
        $this->stagePost('continue', ['acknowledge' => '1']);
        $GLOBALS['api']->remove = ['data' => (object) []];
        $this->stagePost('remove', ['confirm' => '1']);
        self::assertArrayNotHasKey('dataset_snapshot_removal', $_SESSION);
        self::assertArrayNotHasKey('notification', $_SESSION);
        self::assertStringContainsString('submission outcome is unknown', $GLOBALS['xtpl']->text('main.perex'));
        self::assertCount(2, $GLOBALS['api']->requests);
        $this->stagePost('remove', ['confirm' => '1']);
        self::assertCount(2, $GLOBALS['api']->requests);
    }

    public function testTransportFailureConsumesProgressionWithoutNotificationOrReplay(): void
    {
        $this->previewPost();
        $this->stagePost('continue', ['acknowledge' => '1']);
        $GLOBALS['api']->failure = new RuntimeException('connection lost');
        try {
            $this->stagePost('remove', ['confirm' => '1']);
            self::fail('Transport exception hidden');
        } catch (RuntimeException $e) {
            self::assertSame('connection lost', $e->getMessage());
        }
        self::assertArrayNotHasKey('dataset_snapshot_removal', $_SESSION);
        self::assertArrayNotHasKey('notification', $_SESSION);
        $this->stagePost('remove', ['confirm' => '1']);
        self::assertCount(2, $GLOBALS['api']->requests);
    }

    public function testEmptyListWithOrWithoutPlanEffectStillHasTwoStages(): void
    {
        foreach ([0, 3] as $plans) {
            $this->setUp();
            $preview = self::preview();
            $preview['snapshots'] = [];
            $preview['meta']['plans_to_disable'] = $plans;
            $GLOBALS['api']->preview = $preview;
            $this->previewPost();
            self::assertSame('review', $_SESSION['dataset_snapshot_removal']['stage']);
            self::assertStringContainsString('Snapshots to remove: 0', $GLOBALS['xtpl']->text('main.table'));
            self::assertStringContainsString('Backup plan assignments to remove: ' . $plans, $GLOBALS['xtpl']->text('main.table'));
            self::assertStringContainsString('This dataset only', $GLOBALS['xtpl']->text('main.table'));
            self::assertStringContainsString('None', $GLOBALS['xtpl']->text('main.table'));
            $this->stagePost('continue', ['acknowledge' => '1']);
            self::assertSame('final', $_SESSION['dataset_snapshot_removal']['stage']);
            self::assertCount(1, $GLOBALS['api']->requests);
        }
    }

    public function testAcceptedRemovalUsesOneRealClientRequestAndNormalNotificationThenRedirect(): void
    {
        $script = tempnam(sys_get_temp_dir(), 'snapshot-removal-');
        file_put_contents($script, <<<'PHP'
            <?php
            $root = $argv[1];
            require $root . '/vendor/autoload.php';
            require $root . '/lib/functions.lib.php';
            require $root . '/lib/security.lib.php';
            require $root . '/lib/xtemplate.lib.php';
            require $root . '/forms/dataset.forms.php';
            require $root . '/tests/Regression/DatasetSnapshotRemovalTest.php';
            $api = DatasetSnapshotRemovalTest::client();
            $_SESSION = ['logged_in' => true, 'is_admin' => true, 'csrf_base' => 'acceptance', 'user' => ['id' => 99]];
            $_GET = ['action' => 'remove_snapshots', 'id' => '7', 'return' => '?page=backup'];
            $_SERVER['REQUEST_METHOD'] = 'POST';
            foreach (['preview', 'continue', 'remove'] as $phase) {
                $state = $_SESSION['dataset_snapshot_removal'] ?? null;
                $_POST = ['phase' => $phase, 'recursive' => '0', 'disable_plans' => '0', 'acknowledge' => '1', 'confirm' => '1',
                    'manifest_digest' => $state['preview']['meta']['manifest_digest'] ?? '',
                    'csrf_token' => csrf_token($state ? 'dataset_snapshot_removal:' . $state['nonce'] . ':' . $state['stage'] : 'dataset_snapshot_removal:preview:7', 1)];
                $api->options = ['recursive' => false, 'disable_plans' => false];
                $xtpl = new XTemplate($root . '/template/template.html');
                if ($phase === 'remove') {
                    register_shutdown_function(function () use ($api) {
                        echo json_encode(['requests' => $api->requests, 'notification' => $_SESSION['notification'] ?? null,
                            'review' => $_SESSION['dataset_snapshot_removal'] ?? null], JSON_THROW_ON_ERROR);
                    });
                }
                dataset_snapshot_removal_page();
            }
            throw new RuntimeException('Accepted removal did not redirect');
            PHP);
        try {
            $process = proc_open([PHP_BINARY, $script, dirname(__DIR__, 2)], [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
            self::assertIsResource($process);
            fclose($pipes[0]);
            $stdout = stream_get_contents($pipes[1]);
            $stderr = stream_get_contents($pipes[2]);
            fclose($pipes[1]);
            fclose($pipes[2]);
            self::assertSame(0, proc_close($process), $stderr);
            self::assertSame('', $stderr);
            $result = json_decode($stdout, true, flags: JSON_THROW_ON_ERROR);
            self::assertSame(['dataset.preview_snapshot_removal', 'dataset.remove_snapshots'], array_column($result['requests'], 'action'));
            self::assertSame(['recursive' => false, 'disable_plans' => false, 'manifest_digest' => self::preview()['meta']['manifest_digest']], $result['requests'][1]['params']);
            self::assertSame('/v7.0/datasets/7/remove_snapshots', $result['requests'][1]['path']);
            self::assertSame('POST', $result['requests'][1]['method']);
            self::assertSame('dataset', $result['requests'][1]['input_namespace']);
            self::assertSame('Snapshot and backup removal has been queued.', $result['notification']['title']);
            self::assertNull($result['review']);
        } finally {
            unlink($script);
        }
    }

    public function testMissingOrCrossDatasetCsrfRejectsBeforePreview(): void
    {
        $_SERVER['REQUEST_METHOD'] = 'POST';
        $_POST = ['phase' => 'preview', 'csrf_token' => csrf_token('dataset_snapshot_removal:preview:8', 1)];
        $this->expectException(CsrfTokenInvalid::class);
        dataset_snapshot_removal_page();
    }

    private function previewPost(array $options = []): void
    {
        $_SERVER['REQUEST_METHOD'] = 'POST';
        $_POST = $options + ['phase' => 'preview', 'recursive' => '0', 'disable_plans' => '1', 'csrf_token' => csrf_token('dataset_snapshot_removal:preview:7', 1)];
        $GLOBALS['api']->options = dataset_snapshot_removal_options($_POST);
        $this->page();
    }

    private function stagePost(string $phase, array $extra = []): void
    {
        $s = $_SESSION['dataset_snapshot_removal'] ?? null;
        $_SERVER['REQUEST_METHOD'] = 'POST';
        $_POST = $extra + ['phase' => $phase, 'recursive' => ($s['options']['recursive'] ?? false) ? '1' : '0', 'disable_plans' => ($s['options']['disable_plans'] ?? true) ? '1' : '0',
            'manifest_digest' => $s['preview']['meta']['manifest_digest'] ?? self::preview()['meta']['manifest_digest'],
            'csrf_token' => $s ? csrf_token('dataset_snapshot_removal:' . $s['nonce'] . ':' . $s['stage'], 1) : 'invalid'];
        $this->page();
    }

    private function page(): void
    {
        $GLOBALS['xtpl'] = new XTemplate(dirname(__DIR__, 2) . '/template/template.html');
        global $api, $xtpl;
        require dirname(__DIR__, 2) . '/pages/page_dataset.php';
    }

    public static function preview(array $options = ['recursive' => false, 'disable_plans' => true]): array
    {
        return ['snapshots' => array_map(static fn($id) => ['id' => $id, 'dataset_id' => 7, 'dataset_name' => '<script>', 'label' => null, 'created_at' => '2026-11-26T00:00:00Z'], [11, 12]),
            'meta' => ['manifest_digest' => 'v3:' . str_repeat('a', 64), 'plans_to_disable' => $options['disable_plans'] ? 1 : 0]];
    }

    public static function client(): \HaveAPI\Client
    {
        $client = new class ('https://api.example') extends \HaveAPI\Client {
            public array $requests = [];
            public array $options = ['recursive' => false, 'disable_plans' => true];
            public array $remove = ['chain' => 42];
            public ?array $preview = null;
            public ?object $previewResponse = null;
            public ?Throwable $failure = null;
            public function directCall(\HaveAPI\Client\Action $action, $params = [], &$time = null)
            {
                $key = 'dataset.' . $action->name();
                $this->requests[] = ['action' => $key, 'params' => $params, 'path' => $action->path(), 'method' => $action->httpMethod(), 'input_namespace' => $action->getNamespace('input')];
                if ($action->name() === 'remove_snapshots' && $this->failure) {
                    throw $this->failure;
                }
                $entry = $action->name() === 'preview_snapshot_removal' ? ['data' => $this->preview ?? DatasetSnapshotRemovalTest::preview($this->options)] : $this->remove;
                $time = 0.0;
                if (isset($entry['envelope'])) {
                    return (object) ['code' => 200, 'body' => $entry['envelope']];
                }
                $response = $action->name() === 'preview_snapshot_removal'
                    ? $this->previewResponse ?? (object) ['snapshots' => $entry['data']['snapshots'], '_meta' => (object) ($entry['data']['meta'] + ['path_params' => [7]])]
                    : (object) ['dataset' => $entry['data'] ?? (object) [], '_meta' => (object) ['action_state_id' => $entry['chain'] ?? null, 'path_params' => [7]]];
                return (object) ['code' => 200, 'body' => (object) ['status' => $entry['status'] ?? true, 'message' => $entry['message'] ?? '', 'errors' => $entry['errors'] ?? (object) [],
                    'response' => ($entry['status'] ?? true) ? $response : null]];
            }
        };
        $action = static fn($name, $input, $output, $layout = 'hash') => (object) ['aliases' => [], 'method' => 'POST', 'path' => '/v7.0/datasets/{dataset_id}/' . $name, 'blocking' => $name === 'remove_snapshots', 'meta' => (object) [],
            'input' => (object) ['layout' => 'hash', 'namespace' => 'dataset', 'parameters' => (object) $input],
            'output' => (object) ['layout' => $layout, 'namespace' => 'dataset', 'parameters' => (object) $output]];
        $booleans = ['recursive' => (object) ['type' => 'Boolean'], 'disable_plans' => (object) ['type' => 'Boolean']];
        $client->setDescription((object) ['authentication' => (object) [], 'meta' => (object) ['namespace' => '_meta'], 'resources' => (object) ['dataset' => (object) ['resources' => (object) [], 'actions' => (object) [
            'preview_snapshot_removal' => $action('preview_snapshot_removal', $booleans, [
                'id' => (object) ['type' => 'Integer'], 'dataset_id' => (object) ['type' => 'Integer'], 'dataset_name' => (object) ['type' => 'String'],
                'created_at' => (object) ['type' => 'Datetime', 'nullable' => true], 'label' => (object) ['type' => 'String', 'nullable' => true],
            ], 'hash_list'),
            'remove_snapshots' => $action('remove_snapshots', $booleans + ['manifest_digest' => (object) ['type' => 'String']], [], 'object'),
        ]]]]);
        $preview = $client->getDescription()->resources->dataset->actions->preview_snapshot_removal;
        $preview->output->namespace = 'snapshots';
        $preview->meta = (object) ['global' => (object) ['output' => (object) ['parameters' => (object) [
            'manifest_digest' => (object) ['type' => 'String'], 'plans_to_disable' => (object) ['type' => 'Integer'],
        ]]]];
        return $client;
    }
}
