<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>WSTools</title>
  <meta name="theme-color" content="#1C5063">
  <link rel="icon" type="image/png" href="favicon.png">
  <link rel="apple-touch-icon" href="favicon.png">
  <link rel="stylesheet" href="style.css">
  <link rel="stylesheet" href="home.css">
</head>
<body>
  <div class="app" id="app">
    <header class="topbar">
      <div class="brand">
        <img src="favicon.png" alt="" class="brand-logo">
        <div>
          <h1>WSTools</h1>
          <p class="brand-sub">Bookmarklet tools for WellSky</p>
        </div>
      </div>
    </header>
    <main class="content">
      <section class="card">
        <h2>Add tools to your browser</h2>
        <ol class="steps">
          <li>Show your bookmarks bar. In Safari choose <strong>View &rsaquo; Show Favorites Bar</strong>; in Chrome or Edge press <strong>Ctrl/Cmd + Shift + B</strong>.</li>
          <li>Drag the button for each tool you want from the lists below onto the bar.</li>
          <li>Log in to WellSky, then click the tool's bookmark from any WellSky page.</li>
        </ol>
        <p class="hint">
          Can't drag a button? Use that tool's <strong>Copy code</strong> button, bookmark any page, then replace the bookmark's address with the copied code.
        </p>
      </section>
      <div id="groups" class="tool-groups" aria-live="polite">
        <p class="hint">Loading tools...</p>
      </div>
      <section class="card">
        <h2>Good to know</h2>
        <ul class="plain-list">
          <li>Tools open on top of your WellSky page and use your own logged-in session. Nothing is saved or sent anywhere except WellSky.</li>
          <li>Tool updates apply automatically. If a tool ever asks you to update its bookmark, delete the old one and drag the new button from this page.</li>
        </ul>
      </section>
    </main>
  </div>
  <script src="app.js"></script>
</body>
</html>
