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

function webui_account_theme_write_resource()
{
    global $api;

    $resource = $api->webui_user_setting;

    return $resource && $resource->set ? $resource : null;
}

function webui_save_account_theme(string $userId, string $value): ?string
{
    try {
        $resource = webui_account_theme_write_resource();
        if ($resource === null) {
            return _('The account theme is unavailable.');
        }

        $saved = $resource->set('ui', 'theme', ['value' => $value]);
        $receipt = $saved instanceof \HaveAPI\Client\ResourceInstance ? $saved->getApiResponse() : null;
        $row = $receipt?->getResponse();
        if (
            $receipt?->isOk() === true
            && ($row->namespace ?? null) === 'ui'
            && ($row->key ?? null) === 'theme'
            && ($row->user->id ?? null) === (int) $userId
            && ($row->value ?? null) === $value
        ) {
            return null;
        }
    } catch (\HaveAPI\Client\Exception\ActionFailed $e) {
        if ($e->getResponse()->isOk() === false) {
            return _('Could not save the account theme.');
        }
    } catch (\HaveAPI\Client\Exception\ValidationError $e) {
        return _('Could not save the account theme.');
    } catch (\HaveAPI\Client\Exception\Base|\Httpful\Exception\ConnectionErrorException|\Httpful\Exception\JsonParseException $e) {
        // A missing receipt leaves the result unknown until the next read.
    }

    return _('Could not confirm the account theme change.');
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
