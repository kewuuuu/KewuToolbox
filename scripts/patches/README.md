The Windows source snapshots come from **get-windows 10.0.0**, licensed under
the accompanying `get-windows-LICENSE` (MIT).

`get-windows-10.0.0-upstream.cc` is the unchanged npm source and a regression
fixture. `get-windows-10.0.0-main.cc` is the maintained replacement. The patch
script checks the package identity and complete source SHA256 before writing;
it recognizes an already applied patch and rejects any other upstream or local
source. Only CRLF/LF differences are normalized.

After applying the patch, rebuild the native binding **from source**. A stock
prebuilt download has the old enumeration behavior. The rebuilt addon exposes
`kewuWindowEnumerationPatch` so packaging checks can verify the actual binary.

Run the source policy tests with:

```text
node --test scripts/patch-get-windows.test.cjs
```

On Windows, verify the rebuilt binary using an isolated, offscreen fixture:

```text
node --test scripts/window-enumeration-native.test.cjs
```

The fixture creates only its own windows with `WS_EX_NOACTIVATE`, verifies
borderless and explicit app windows, rejects auxiliary windows, then destroys
its own HWNDs and verifies their removal. It never changes an existing window,
foreground selection, clipboard, application data, or installation.
