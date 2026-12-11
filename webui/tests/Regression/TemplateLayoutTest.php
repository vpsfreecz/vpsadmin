<?php

use PHPUnit\Framework\TestCase;

final class TemplateLayoutTest extends TestCase
{
    protected function setUp(): void
    {
        $root = dirname(__DIR__, 2);
        require_once $root . '/lib/functions.lib.php';
        require_once $root . '/lib/security.lib.php';
        require_once $root . '/lib/xtemplate.lib.php';
        $_SESSION = [];
        $_SERVER['REQUEST_METHOD'] = 'GET';
    }

    public function testPerexOnlyOmitsEmptyBodyHeadingAndAside(): void
    {
        $template = $this->template();
        $template->perex('vpsAdmin', '<strong>About</strong>');
        $page = $this->render($template);

        self::assertSame(1, $page->query('//*[@id="content" and @class="perex-only"]')->length);
        self::assertSame('vpsAdmin', $page->evaluate('string(//*[@id="perex"]/h1)'));
        self::assertSame('About', $page->evaluate('string(//*[@id="perex"]/p/strong)'));
        self::assertSame(0, $page->query('//*[@id="content-in"] | //*[@id="aside"]')->length);
    }

    public function testTitlesIncludingZeroKeepTheirBodyAndHeading(): void
    {
        foreach (['Heading', '0', 0] as $title) {
            $template = $this->template();
            $template->title($title);
            $page = $this->render($template);

            self::assertSame(1, $page->query('//*[@id="content-in"]/h1')->length);
            self::assertSame((string) $title, $page->evaluate('string(//*[@id="content-in"]/h1)'));
            self::assertSame(0, $page->query('//*[@id="content" and @class="perex-only"]')->length);
        }
    }

    public function testSubtitlesKeepTheirExistingProducerPathsWithoutAnEmptyTitle(): void
    {
        $template = $this->template();
        $template->title2('Section');
        $template->title3('Subsection');
        $page = $this->render($template);

        self::assertSame('Section', $page->evaluate('string(//*[@id="content-in"]/h2)'));
        self::assertSame('Subsection', $page->evaluate('string(//*[@id="content-in"]/h3)'));
        self::assertSame(0, $page->query('//*[@id="content-in"]/h1')->length);
    }

    public function testFormAndTableWithoutTitleKeepTheirActualControls(): void
    {
        $template = $this->template();
        $template->form_create('?page=fixture', 'get', 'layout-form', false);
        $template->form_add_input('Value', 'text', 20, 'layout-value', '0');
        $template->form_out('Save');
        $page = $this->render($template);

        self::assertSame(1, $page->query('//*[@id="content-in"]//form[@name="layout-form"]//table')->length);
        self::assertSame('0', $page->evaluate('string(//*[@id="content-in"]//input[@name="layout-value"]/@value)'));
        self::assertSame(0, $page->query('//*[@id="content-in"]/h1')->length);
    }

    public function testWhitespaceTitleAndAdminboxDoNotCreateEmptyPanels(): void
    {
        $template = $this->template();
        $template->title(" \n\t ");
        $template->adminbox(" \n\t ");
        $page = $this->render($template);

        self::assertSame(0, $page->query('//*[@id="content-in"] | //*[@id="aside"]')->length);
    }

    public function testEachSidebarProducerRetainsRealContentAndDynamicMounts(): void
    {
        foreach (['sidebar', 'sidebar_fragment', 'helpbox', 'transaction_chains', 'adminbox'] as $producer) {
            $template = $this->template();
            switch ($producer) {
                case 'sidebar':
                    $template->sbar_add('Action', '?page=fixture');
                    $template->sbar_out('Actions');
                    break;
                case 'sidebar_fragment':
                    $template->sbar_add_fragment('<div id="dynamic-sidebar"></div>');
                    break;
                case 'helpbox':
                    $template->helpbox('Help', '<a href="?page=cluster&amp;action=helpboxes_add">Edit help box</a>');
                    break;
                case 'transaction_chains':
                    $template->transaction_chains_out();
                    break;
                case 'adminbox':
                    $template->adminbox('<img id="sidebar-image" src="fixture.png">');
                    break;
            }
            $page = $this->render($template);
            self::assertSame(1, $page->query('//*[@id="aside"]')->length, $producer);
            self::assertSame(0, $page->query('//*[@id="content-in"]')->length, $producer);
            switch ($producer) {
                case 'sidebar':
                    self::assertSame('Action', $page->evaluate('string(//*[@id="aside"]/ul/li/a)'));
                    break;
                case 'sidebar_fragment':
                    self::assertSame(1, $page->query('//*[@id="aside"]/*[@id="dynamic-sidebar"]')->length);
                    break;
                case 'helpbox':
                    self::assertSame('Edit help box', $page->evaluate('string(//*[@id="aside"]//a)'));
                    break;
                case 'transaction_chains':
                    self::assertSame(5, $page->query('//*[@id="aside"]//*[@id="transactions"]//th')->length);
                    self::assertSame(0, $page->query('//*[@id="transactions"]//td')->length);
                    break;
                case 'adminbox':
                    self::assertSame(1, $page->query('//*[@id="aside"]/img[@id="sidebar-image"]')->length);
                    break;
            }
        }
    }

    private function template(): XTemplate
    {
        return new XTemplate(dirname(__DIR__, 2) . '/template/template.html');
    }

    private function render(XTemplate $template): DOMXPath
    {
        $template->prepare_layout();
        $template->parse('main');
        $document = new DOMDocument();
        @$document->loadHTML('<?xml encoding="UTF-8">' . $template->text('main'));
        return new DOMXPath($document);
    }
}
