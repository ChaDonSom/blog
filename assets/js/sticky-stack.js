;(function () {
  var root = document.querySelector(".post-content")
  if (!root) return

  var api = window.StickyHeadings
  if (!api || typeof api.bindStickyHeadings !== "function") return

  api.bindStickyHeadings(root)

  var topographyApi = window.TopographyToggle
  if (!topographyApi || typeof topographyApi.bindTopographyToggle !== "function") return

  // Bind once, here only: a second binding means two controllers fighting over one scroll position.
  // The whole sheet of paper moves with the held heading, not just the text on it.
  topographyApi.bindTopographyToggle(root, { surface: root.closest(".post-shell") })
})()
