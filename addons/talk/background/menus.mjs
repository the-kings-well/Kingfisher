/*
 * The context menu items of the Talk page (app/menu.mjs shows them). They are hidden until the page shows the ones
 * that apply to the place of the right-click. The sort items are radio items: one group.
 */
export const MENU_ITEMS = [
  ["fav-add", "Add to favourites"],
  ["fav-remove", "Remove from favourites"],
  ["sort-recent", "Sort by recent activity", "radio"],
  ["sort-name", "Sort by name", "radio"],
  ["sort-custom", "Custom order", "radio"],
  ["retry", "Retry sending"],
  ["reply", "Reply"],
  ["edit", "Edit message"],
  ["delete", "Delete message…"],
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
