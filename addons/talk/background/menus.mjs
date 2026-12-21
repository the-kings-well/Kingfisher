/*
 * The context menu items of the Talk page (app/menu.mjs shows them). They are hidden until the page shows the ones
 * that apply to the place of the right-click, with their titles (the reactions: the quick reactions of the settings).
 * The sort items are radio items: one group.
 */
const QUICK_MAX = 10; // TalkSession.quickReactions(): at most 10
export const MENU_ITEMS = [
  ["fav-add", "Add to favourites"],
  ["fav-remove", "Remove from favourites"],
  ["sort-recent", "Sort by recent activity", "radio"],
  ["sort-name", "Sort by name", "radio"],
  ["sort-custom", "Custom order", "radio"],
  ["retry", "Retry sending"],
  ...Array.from({ length: QUICK_MAX }, (_, i) => [`react-${i}`, "React"]),
  ["reply", "Reply"],
  ["edit", "Edit message"],
  ["delete", "Delete message…"],
  ["thread", "Open thread"],
  ["calendar", "Open in Calendar"],
  ["copy", "Copy text"],
  ["more", "Load older messages"],
];

/** Make the items. pageUrl: the pattern of the add-on pages that show them. */
export async function createMenus(menus, pageUrl) {
  await menus.removeAll();
  for (const [id, title, type = "normal"] of MENU_ITEMS) {
    menus.create({
      id,
      title,
      type,
      visible: false,
      contexts: ["page", "link", "selection", "frame", "image"],
      documentUrlPatterns: [pageUrl],
    });
  }
}
