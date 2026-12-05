<?php

function vps_read_return_target($target, $allow_details = false)
{
    $target = local_redirect_target($target, null);
    if ($target === null) {
        return null;
    }

    $parts = parse_url($target);
    $script = $_SERVER['SCRIPT_NAME'] ?? '/index.php';
    if (!in_array($parts['path'] ?? '', ['', '/', 'index.php', './index.php', $script, rtrim(dirname($script), '/') . '/'], true)) {
        return null;
    }

    parse_str($parts['query'] ?? '', $params);
    if (($params['page'] ?? null) !== 'adminvps'
        || !in_array($params['action'] ?? '', $allow_details ? ['', 'list', 'info'] : ['', 'list'], true)
        || array_key_exists('run', $params)
        || array_key_exists('t', $params)
        || array_key_exists('return_url', $params)) {
        return null;
    }

    return $target;
}

function vps_list_return_url()
{
    return vps_read_return_target($_POST['return_url'] ?? $_GET['return_url'] ?? null);
}

function vps_list_return_query()
{
    $target = vps_list_return_url();
    return $target === null ? '' : '&return_url=' . urlencode($target);
}

function vps_list_source_url()
{
    // strict-origin referrers omit the query, so carry the list context explicitly.
    $params = $_GET;
    unset($params['run'], $params['t'], $params['return_url']);
    $params['page'] = 'adminvps';
    if (isset($params['action'])) {
        $params['action'] = 'list';
    }

    return '?' . http_build_query($params);
}

function vps_run_redirect_path($veid)
{
    $fallback = ($_GET['action'] ?? null) == 'info'
        ? '?page=adminvps&action=info&veid=' . $veid
        : '?page=adminvps&action=list';

    $explicit = vps_list_return_url();
    if ($explicit !== null) {
        return $explicit;
    }

    $referer = vps_run_referer_target($_SERVER['HTTP_REFERER'] ?? null);
    $current = local_redirect_target($_SERVER['REQUEST_URI'] ?? '', null);

    if ($referer !== null && $current !== null && $referer !== $current) {
        return $referer;
    }

    return $fallback;
}

function vps_run_referer_target($referer)
{
    if (!is_string($referer)) {
        return null;
    }

    $referer = trim($referer);
    if ($referer === '') {
        return null;
    }

    $parts = parse_url($referer);
    if ($parts === false) {
        return null;
    }

    if (!isset($parts['scheme']) && !isset($parts['host'])) {
        return vps_read_return_target($referer, true);
    }

    if (!isset($parts['scheme'], $parts['host'])) {
        return null;
    }

    $scheme = strtolower($parts['scheme']);
    if ($scheme !== 'http' && $scheme !== 'https') {
        return null;
    }

    $host = $_SERVER['HTTP_HOST'] ?? $_SERVER['SERVER_NAME'] ?? null;
    if ($host === null) {
        return null;
    }

    $refererHost = $parts['host'];
    if (isset($parts['port'])) {
        $refererHost .= ':' . $parts['port'];
    }

    if (strcasecmp($refererHost, $host) !== 0) {
        return null;
    }

    $target = $parts['path'] ?? '/';

    // An origin-only referrer carries no VPS return context.
    if ($target === '/' && ($parts['query'] ?? '') === '') {
        return null;
    }

    if (isset($parts['query'])) {
        $target .= '?' . $parts['query'];
    }

    if (isset($parts['fragment'])) {
        $target .= '#' . $parts['fragment'];
    }

    return vps_read_return_target($target, true);
}
