// @refresh reload
import { createHandler, StartServer } from "@solidjs/start/server";
import { BRAND_ICON_LINKS } from "~/lib/brand-icon-links";

export default createHandler(() => (
  <StartServer
    document={({ assets, children, scripts }) => (
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>Ugoite</title>
          {
            // deno-lint-ignore jsx-key -- static Solid list; key is not a DOM attribute
            BRAND_ICON_LINKS.map((link) => <link {...link} />)
          }
          {assets}
        </head>
        <body>
          <div id="app">{children}</div>
          {scripts}
        </body>
      </html>
    )}
  />
));
