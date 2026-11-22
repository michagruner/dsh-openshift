// Brand skin plugin: corporate palette + fonts + hero/sidebar brand slots.
//
// 1. Palette: ctx.theme.overrideTokens layers the brand colors over the
//    ACTIVE builtin theme (survives the durable settings hydration that
//    resets setTheme'd third-party themes; the user keeps their light/dark
//    choice). Re-applied on every boot (layers are in-memory).
// 2. Fonts: text font stack via setFontFamily.
// 3. Hero + sidebar brand slots: the brand logo (graphic — placeholder,
//    swap in the org-supplied logo asset) and the brand name (text — set
//    via BRAND_NAME below). The shipped official-brand row is disabled in
//    this bundle's patch, which removes the builtin hero artwork.
// 4. The hero claim text is a shipped locale string in the BUILT client
//    bundle; locale.register cannot override an existing namespace. In the
//    test container the built strings are patched in place; the supported
//    production route is a custom client build profile.
window.__ModuleLoader__.load({
  id: '@local/dsh-theme-brand',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // Display values (your brand decision — set here, not hardcoded elsewhere).
    const BRAND_NAME = 'Brand 2.0';

    const OVERRIDES = {
      '--dsw-alias-brand-primary':   { light: '#004c91', dark: '#8fc0ea' },
      '--dsw-alias-bg-base':         { light: '#e9eef4', dark: '#101c27' },
      '--dsw-alias-bg-layer-1':      { light: '#ffffff', dark: '#1c2a38' },
      '--dsw-alias-bg-layer-2':      { light: '#dbe5f0', dark: '#243447' },
      '--dsw-alias-bg-overlay':      { light: '#ffffff', dark: '#253444' },
      '--dsw-alias-border-l1':       { light: '#c9d6e4', dark: '#2e3d4d' },
      '--dsw-alias-border-l2':       { light: '#9fb6cc', dark: '#3a4a5c' },
      '--dsw-alias-label-primary':   { light: '#16283c', dark: '#e8eef4' },
      '--dsw-alias-label-secondary': { light: '#4a5a6c', dark: '#9fb0c0' },
      '--dsw-specific-sidebar-fill': { light: '#eef3f9', dark: '#141f2b' },
    };

    // Logo placeholder (graphic): replace with the org-supplied logo asset.
    function BrandLogo(props) {
      const size = (props && props.size) || 34;
      return h('svg', {
        viewBox: '0 0 64 64', width: size, height: size,
        'aria-label': 'Logo', role: 'img',
        style: { display: 'block', flexShrink: 0 },
      },
        h('rect', { x: 2, y: 2, width: 60, height: 60, rx: 12, fill: '#004c91' }),
        h('text', {
          x: 32, y: 40, textAnchor: 'middle', fill: '#ffffff',
          fontFamily: 'Segoe UI, Liberation Sans, Arial, sans-serif',
          fontSize: 17, fontWeight: 700,
        }, 'Logo'),
      );
    }

    // Brand name (text).
    function BrandName() {
      return h('span', {
        style: {
          fontWeight: 700, fontSize: 15, whiteSpace: 'nowrap',
          color: 'var(--dsw-alias-brand-primary, #004c91)',
          letterSpacing: '0.01em',
        },
      }, BRAND_NAME);
    }

    return {
      inject: ['theme', 'slots'],
      apply(ctx) {
        ctx.theme.overrideTokens('@local/dsh-theme-brand', OVERRIDES);
        if (typeof ctx.theme.setFontFamily === 'function') {
          try {
            ctx.theme.setFontFamily('text', "Segoe UI, Liberation Sans, Arial");
          } catch {
            // font choice is cosmetic; never block the palette layer
          }
        }
        // Hero: replace the builtin fish fallback next to the headline.
        ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({
          name: 'conversation.hero.brand.mark',
          id: 'brand-logo',
        }, BrandLogo));
        // Sidebar upper-left: logo + brand name.
        ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({
          name: 'sidebar.brand.mark',
          id: 'sidebar-brand-logo',
        }, BrandLogo));
        ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
          name: 'sidebar.brand.name',
          id: 'sidebar-brand-name',
        }, BrandName));
      },
    };
  },
});
