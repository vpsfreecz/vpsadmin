# WebUI account appearance

Both WebUIs read the account's saved theme from the WebUI plugin's `ui/theme`
setting. The [settings resource][settings-resource] scopes reads and writes to
the authenticated user. To read the theme through Index, filter by
`namespace=ui` and `key=theme` and use the matching row.

To save a theme from the profile, send
`PUT /v7.0/webui_user_settings/ui/theme` with a body like this.

```json
{"webui_user_setting":{"value":"dark"}}
```

The value is a single JSON string and must be exactly `auto`, `light` or
`dark`. `auto` follows the current system color scheme. The other values
force a scheme. If the value is invalid, the API returns a validation error
and keeps the saved value. Deleting the row restores the fallback to
`ui/settings`.

Quick theme controls set an override for the current browser. The saved
`ui/theme` value takes precedence over `ui/settings` even when it is `auto`.
If `ui/theme` is absent, read the legacy `theme` from `ui/settings`, which
can be a JSON object or a string containing one. Read legacy `system` as
`auto` and keep `light` and `dark`. An invalid `ui/theme` or a missing or
invalid legacy preference defaults to `auto`. Reads and sign-in leave stored
rows as they are.

Deploy validation before enabling profile writes when possible. Older API
workers with the plugin accept the scalar and may also accept invalid values,
so clients validate values they read. A server without the plugin offers
browser-local appearance only. Older WebUIs continue to use their existing
preferences and ignore `ui/theme`. Both settings remain readable after a code
rollback. After upgrading again, a saved `ui/theme` takes precedence over
changes an older WebUI made to `ui/settings`.

[settings-resource]: ../plugins/webui/api/resources/webui_user_setting.rb
