import { createSampler } from "./project-switch-sampler.mjs";

// Only the bounded sample reads layout. These checks are serialized into the
// existing verified main frame and reused by the browser fixture.
function nativeDom() {
  const unavailable =
    '[hidden], [inert], [aria-hidden="true"], [data-app-shell-active-page="false"]';
  const busy =
    '[aria-busy="true"], [role="progressbar"], [data-loading="true"]';
  const controls =
    'button, select, input:not([type="hidden"]), textarea, a[href], [role="button"], [role="switch"], [role="combobox"], [role="treeitem"], [contenteditable="true"]';
  const visible = (node) =>
    node &&
    !node.closest(unavailable) &&
    node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const unique = (nodes) => (nodes.length === 1 ? nodes[0] : null);
  const matching = (root, selector, pattern) =>
    unique(
      [...(root?.querySelectorAll(selector) ?? [])].filter(
        (node) =>
          pattern.test(
            (node.getAttribute("aria-label") || node.textContent).trim()
          ) && visible(node)
      )
    );
  const hits = (node, viewport) => {
    if (
      !visible(node) ||
      node.closest(`${busy}, :disabled, [aria-disabled="true"]`)
    )
      return false;
    const bounds = node.getBoundingClientRect();
    const left = Math.max(0, bounds.left, viewport.left);
    const right = Math.min(innerWidth, bounds.right, viewport.right);
    const top = Math.max(0, bounds.top, viewport.top);
    const bottom = Math.min(innerHeight, bounds.bottom, viewport.bottom);
    return (
      left < right &&
      top < bottom &&
      node.contains(
        document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
      )
    );
  };
  const actionable = (root, viewport) =>
    (root.matches(controls) && hits(root, viewport)) ||
    [...root.querySelectorAll(controls)].some((control) =>
      hits(control, viewport)
    );
  return { unavailable, busy, visible, unique, matching, hits, actionable };
}

function panelInteraction({
  unavailable,
  busy,
  visible,
  unique,
  hits,
  actionable,
}) {
  return (operation) => {
    const button = unique(
      [
        ...document.querySelectorAll(
          '[data-app-shell-workspace-layout-toggle="right-panel"][aria-pressed]'
        ),
      ]
        .map((node) =>
          node.matches("button") ? node : node.querySelector("button")
        )
        .filter(visible)
    );
    const open = button?.getAttribute("aria-pressed") === "true";
    if (operation === "open" || operation === "close")
      return { button: open === (operation === "close") ? button : null };

    const viewport = unique(
      [
        ...document.querySelectorAll(
          '[data-app-shell-main-surface] [data-app-shell-focus-area="right-panel"] [data-app-shell-pane-content-viewport]'
        ),
      ].filter((node) => !node.closest('[data-app-shell-active-page="false"]'))
    );
    const root = viewport?.closest('[data-app-shell-focus-area="right-panel"]');
    const panels = [
      ...(viewport?.querySelectorAll(
        '[role="tabpanel"][data-app-shell-tab-panel-controller][data-tab-id]'
      ) ?? []),
    ];
    const selected = unique(
      panels.filter(
        (node) =>
          !node.closest(
            '[hidden], [aria-hidden="true"]:not([data-app-shell-focus-area="right-panel"]), [inert]:not([data-app-shell-focus-area="right-panel"])'
          )
      )
    );
    const selectedTabs = [
      ...(root?.querySelectorAll('[role="tab"][aria-selected="true"]') ?? []),
    ];
    const destination =
      unique(selectedTabs)
        ?.closest("[data-tab-id]")
        ?.getAttribute("data-tab-id") ?? selected?.getAttribute("data-tab-id");
    const isAnimating = () =>
      root
        ?.getAnimations()
        .some(
          (animation) => animation.pending || animation.playState === "running"
        );
    if (operation === "state" || operation === "start") {
      const animating = isAnimating();
      const shown = visible(root) && root.getBoundingClientRect().width > 1;
      const closed = !open && !animating && !shown;
      if (operation === "start")
        return {
          button,
          status: !button
            ? "target-not-available"
            : open
              ? "already-open"
              : closed
                ? null
                : "not-collapsed",
        };
      return {
        available: Boolean(button),
        open,
        destination,
        closed,
        opened: open && shown && !animating,
      };
    }

    if (!open || !visible(root)) return {};
    const bounds = root.getBoundingClientRect();
    if (
      bounds.width <= 1 ||
      bounds.height <= 1 ||
      bounds.right <= 0 ||
      bounds.left >= innerWidth
    )
      return {};
    const animating = isAnimating();
    const active =
      !animating && selected?.getAttribute("data-tab-id") === destination
        ? selected
        : null;
    const viewportBounds = viewport.getBoundingClientRect();
    const clip = {
      left: Math.max(bounds.left, viewportBounds.left),
      right: Math.min(bounds.right, viewportBounds.right),
      top: Math.max(bounds.top, viewportBounds.top),
      bottom: Math.min(bounds.bottom, viewportBounds.bottom),
    };
    const empty = [
      ...(active?.querySelectorAll('p, span, [role="status"]') ?? []),
    ].some(
      (node) =>
        /^(?:No files in this folder|此文件夹中没有文件|此文件夹中无文件|此文件夹为空|No changes(?: to review)?|没有更改|无更改|没有变更|无变更)$/u.test(
          node.textContent.trim()
        ) && hits(node, clip)
    );
    return {
      feedback: true,
      destination,
      bounds: [
        bounds.x,
        bounds.y,
        bounds.width,
        bounds.height,
        clip.left,
        clip.right,
      ],
      animating,
      ready: Boolean(
        destination &&
        active &&
        !active.closest(`${unavailable}, ${busy}`) &&
        visible(active) &&
        (empty || actionable(active, clip))
      ),
    };
  };
}

function settingsInteraction({ busy, visible, unique, matching, actionable }) {
  return (operation) => {
    const trigger = matching(
      document,
      'button[aria-haspopup="menu"][aria-expanded]',
      /^(?:Open profile menu|打开个人资料菜单)$/u
    );
    const menuOpen = trigger?.getAttribute("aria-expanded") === "true";
    const navigation = unique(
      [
        ...document.querySelectorAll("[data-settings-nav-scroll-container]"),
      ].filter(visible)
    );
    const root = navigation?.closest(
      '[role="dialog"].settings-dialog, [data-app-shell-feature-navigation="true"], main'
    );
    const open = Boolean(navigation);

    if (operation === "menu" || operation === "dismiss-menu")
      return {
        button: menuOpen === (operation === "dismiss-menu") ? trigger : null,
      };
    if (operation === "state")
      return { available: Boolean(trigger), open, menuOpen };
    if (operation === "start") {
      const button = menuOpen
        ? matching(
            document,
            '[role="menu"] [role="menuitem"]',
            /^(?:Settings|设置)(?:\s*Ctrl\s*\+\s*,)?$/u
          )
        : null;
      return {
        button,
        status: open ? "already-open" : button ? null : "target-not-available",
      };
    }
    if (operation === "close") {
      const back = matching(
        root,
        'button, a, [role="link"]',
        /^(?:Back to app|Close settings|Close|返回应用|返回主界面|返回到应用|关闭设置|关闭)$/u
      );
      if (back || !navigation?.closest("[data-sidebar-navigation-root]"))
        return { button: back };
      return {
        button: unique(
          [
            ...document.querySelectorAll(
              'button[data-sidebar-destination="builtin:home"]'
            ),
          ].filter(visible)
        ),
      };
    }
    if (!open) return {};

    const current = unique(
      [
        ...navigation.querySelectorAll(
          '[data-settings-panel-slug][aria-current="page"]'
        ),
      ].filter(visible)
    );
    const panel = unique(
      [...(root?.querySelectorAll("[data-settings-panel]") ?? [])].filter(
        visible
      )
    );
    const destination = current?.getAttribute("data-settings-panel-slug");
    // Tie visible controls to the section's native settings-search entries.
    // The outer settings panel is shared by routes and can retain old content.
    const entries = {
      account: [
        "account-name",
        "account-username",
        "account-email",
        "account-plan",
      ],
      "general-settings": [
        "general-language",
        "general-plain-text-composer",
        "general-full-view",
        "general-default-file-open-destination",
      ],
    };
    const ids = Object.hasOwn(entries, destination) ? entries[destination] : [];
    const scope = panel?.getBoundingClientRect();
    return {
      feedback: true,
      destination,
      ready: Boolean(
        panel &&
        ids.length &&
        !panel.closest(busy) &&
        ids.some((id) => {
          const entry = panel.querySelector(
            `[data-settings-search-entry="${id}"], [id="${id}"]`
          );
          return entry && actionable(entry, scope);
        })
      ),
    };
  };
}

export function createNativeSampler(page, scenario) {
  const panel = scenario === "right-panel";
  const reader = panel ? panelInteraction : settingsInteraction;
  return createSampler(page, `(${reader})((${nativeDom})())`, {
    observeFrames: true,
    trackExpansion: panel,
    prepareMenu: !panel,
  });
}
