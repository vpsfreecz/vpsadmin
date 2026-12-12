# Remote console router

The console at `/console/:vps_id` opens with the existing session token.
An embedding app can add exactly one `parent_origin` query parameter to that initial
iframe URL. Its value is the app's `window.location.origin`, serialized as an
HTTP or HTTPS origin. It contains only the scheme, host and optional port.

Send the app's resolved light or dark theme on iframe load and whenever it
changes. Use the exact console iframe origin as the `postMessage` target.

```js
frame.contentWindow.postMessage(
  { type: 'vpsadmin-console-theme', theme: 'dark' },
  new URL(frame.src).origin
);
```

The router accepts a theme message only from its immediate parent window with
the bound origin. The message must contain exactly the two fields above, with
`light` or `dark` as the theme. The session token still controls console access;
the origin binding limits theme messages. Keep the existing session and iframe
URL when switching themes.

The console uses its default appearance until it receives a valid theme message.
Direct visits, older embedding apps and invalid or missing origin bindings keep
that default. Older routers ignore the optional origin and theme message.

Theme changes preserve the terminal buffer and input state. The first accepted
theme, and each later switch between light and dark, restore xterm's standard
indexed palette and reset active guest OSC color overrides. Repeated messages
for the current theme preserve later guest color changes. Standard ANSI escape
sequences continue to work.
