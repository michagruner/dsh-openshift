# @local/dsh-theme-brand

Brand skin for the DSH web GUI. Installed into the profile's `node_modules`
and listed in `dsh.profile.bundles` (in production: install the package
directory via **Plugins → Add plugin**).

## What it changes

1. **Palette** — `ctx.theme.overrideTokens()` layers brand colors over the
   ACTIVE builtin theme (light or dark, user's choice). Deliberately *not*
   `register` + `setTheme`: the durable settings hydration re-applies the
   user's persisted light/dark preference after boot and discards a
   setTheme'd third-party theme (found in visual QA; override layers are
   not affected).
2. **Fonts** — text font stack via `setFontFamily`.
3. **Hero brand mark** — occupies `conversation.hero.brand.mark` (single
   slot, builtin fallback is the fish) with the brand logo placeholder.
   Swap the inline placeholder SVG for the org-supplied official logo asset
   (only use trademarks you own or have licensed).
4. **Sidebar brand slots** — occupies `sidebar.brand.mark` +
   `sidebar.brand.name` (the builtin fallbacks are the fish and a
   "local build" label).
5. **Builtin hero artwork removed** — this bundle's patch disables the
   shipped `ui-brand-official` row (its hero artwork layer).

## Display values

`BRAND_NAME` in `client.js` is the one deliberate display string (the brand
text in the sidebar; set it to your brand). Everything else is neutral.

## The hero claim text

The claim is a shipped locale string *inside the built client bundle*
(`dsh-client-ui-conversation/lib/client.js`; `locale.register` cannot
override an existing namespace). In the test container the built strings
were patched in place for all 8 languages. This is **test-only pragmatism**
— an image rebuild reverts it. The supported production route is a
**custom client build profile** (the `official` build-profile mechanism
shows where org branding belongs: own client build with own locale/brand
assets).

## Visual QA

Verified headlessly with a CDP harness + pixel assertions
(`dsh-test/qa/`): computed palette variables, brand logo/name present in
hero and sidebar DOM, builtin artwork absent.
