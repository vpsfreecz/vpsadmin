<?php

function webui_theme_preference($value)
{
    return is_string($value) && in_array($value, ['light', 'dark', 'auto'], true) ? $value : null;
}

function webui_theme_account_id()
{
    $id = $_SESSION['user']['id'] ?? null;

    return isLoggedIn() && empty($_SESSION['context_switch']) && $id ? (string) $id : null;
}

function webui_account_theme()
{
    global $api;

    static $themes = [];

    $userId = webui_theme_account_id();
    if ($userId === null) {
        return null;
    }
    if (array_key_exists($userId, $themes)) {
        return $themes[$userId];
    }

    $themes[$userId] = null;
    try {
        $resource = $api->webui_user_setting;
        if ($resource && $resource->index) {
            $list = $resource->list(['namespace' => 'ui', 'limit' => 64]);
            $response = $list instanceof \HaveAPI\Client\ResourceInstanceList ? $list->getApiResponse() : null;
            $rows = $response?->getResponse();
            if ($response?->isOk() === true && is_array($rows)) {
                $themes[$userId] = webui_theme_from_settings($rows, $userId);
            }
        }
    } catch (\HaveAPI\Client\Exception\Base|\Httpful\Exception\ConnectionErrorException|\Httpful\Exception\JsonParseException $e) {
        // Settings are optional and the rest of the page can still render.
    }

    return $themes[$userId];
}

function webui_theme_from_settings(array $rows, string $userId): string
{
    $legacy = null;
    foreach ($rows as $row) {
        if (($row->namespace ?? null) !== 'ui' || ($row->user->id ?? null) !== (int) $userId) {
            continue;
        }

        if (($row->key ?? null) === 'theme') {
            return webui_theme_preference($row->value ?? null) ?? 'auto';
        }
        if (($row->key ?? null) === 'settings') {
            $legacy = $row->value ?? null;
        }
    }

    if (is_string($legacy)) {
        $legacy = json_decode($legacy);
    }
    $theme = is_object($legacy) ? ($legacy->theme ?? null) : null;

    return $theme === 'light' || $theme === 'dark' ? $theme : 'auto';
}
