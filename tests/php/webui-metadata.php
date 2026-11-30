<?php

// A quick, network-free parser seam for isolated API captures. The VM runs the
// same check with its packaged Composer client before launching browsers.
require $argv[1];
$captureDirectory = $argv[2];
set_error_handler(function ($severity, $message, $file, $line) {
    throw new ErrorException($message, 0, $severity, $file, $line);
});
$provenance = json_decode(file_get_contents("$captureDirectory/provenance.json"), flags: JSON_THROW_ON_ERROR);
$expectedFiles = [];
foreach (['anonymous', 'user', 'admin'] as $role) {
    foreach (['en', 'cs'] as $language) {
        $expectedFiles[] = "$role.$language.json";
        $expectedFiles[] = "system-config.$role.$language.json";
    }
}
$actualFiles = array_keys(get_object_vars($provenance->metadata_sha256));
sort($expectedFiles);
sort($actualFiles);
metadata_assert($provenance->format === 3 && preg_match('/^[a-f0-9]{64}$/', $provenance->source_id), 'Invalid current generated metadata provenance');
metadata_assert($actualFiles === $expectedFiles, 'Incomplete generated metadata inventory');
metadata_assert(count($provenance->loaded_plugins) > 0 && isset($provenance->dependencies->input_id), 'Missing generation profile/dependencies');
metadata_assert($provenance->roles->admin === 99 && $provenance->roles->user === 1 && $provenance->roles->anonymous === null, 'Unexpected generated role profile');
metadata_assert(isset($provenance->consumed_actions->anonymous, $provenance->consumed_actions->user, $provenance->consumed_actions->admin), 'Missing consumed role closure');
foreach ($provenance->metadata_sha256 as $filename => $expected) {
    if (hash_file('sha256', "$captureDirectory/$filename") !== $expected) {
        throw new RuntimeException("Metadata provenance mismatch: $filename");
    }
}

function metadata_assert($condition, $message)
{
    if (!$condition) {
        throw new RuntimeException($message);
    }
}

foreach (['anonymous', 'user', 'admin'] as $role) {
    foreach (['en', 'cs'] as $language) {
        $envelope = json_decode(file_get_contents("$captureDirectory/$role.$language.json"), flags: JSON_THROW_ON_ERROR);
        metadata_assert($envelope->version === '2.0' && $envelope->status === true, 'Invalid captured envelope');
        $api = new \HaveAPI\Client('http://api.vpsadmin.test', '7.0');
        $api->setDescription($envelope->response);
        foreach (($provenance->consumed_actions->{$role} ?? (object) []) as $resourcePath => $names) {
            $resource = $api[$resourcePath];
            foreach ($names as $name) {
                $consumed = $resource->{$name};
                metadata_assert($consumed instanceof \HaveAPI\Client\Action, "Missing consumed action $role/$resourcePath#$name");
                metadata_assert(str_starts_with($consumed->path(), '/v7.0/'), 'Invalid consumed action path');
                foreach (['input', 'output'] as $direction) {
                    if ($consumed->layout($direction)) {
                        metadata_assert(is_object($consumed->getParameters($direction)), "Invalid consumed $direction parameters");
                    }
                }
            }
        }
        $action = $api->system_config->index;
        metadata_assert($action instanceof \HaveAPI\Client\Action, 'PHP failed to discover SystemConfig#index');
        metadata_assert(strtolower($action->httpMethod()) === 'get', 'Unexpected SystemConfig HTTP method');
        metadata_assert(str_starts_with($action->path(), '/v7.0/'), 'Captured action is not API-root/version relative');
        metadata_assert($action->layout('output') === 'object_list', 'PHP output layout mismatch');
        metadata_assert(isset($action->getParameters('output')->category, $action->getParameters('output')->name), 'Missing typed configuration field metadata');
        $config = json_decode(file_get_contents("$captureDirectory/system-config.$role.$language.json"), flags: JSON_THROW_ON_ERROR);
        $response = new \HaveAPI\Client\Response($action, (object) ['code' => 200, 'body' => $config], 0.0);
        metadata_assert($response->isOk() && is_array($response->getResponse()), 'Captured response namespace/list decoding failed');
        $rows = new \HaveAPI\Client\ResourceInstanceList($api, $action, $response);
        foreach ($rows as $row) {
            $attributes = $row->attributes();
            metadata_assert(array_key_exists('category', $attributes) && array_key_exists('name', $attributes), 'Missing typed configuration identity');
        }
        if ($role !== 'anonymous') {
            metadata_assert($api->user->current instanceof \HaveAPI\Client\Action, 'Missing real authenticated user action');
            metadata_assert(isset($api->user->update->getParameters('input')->time_zone), 'Missing consumed user field');
        }
    }
}
echo "Packaged PHP parsed all six role/locale descriptions and configuration responses without network\n";
