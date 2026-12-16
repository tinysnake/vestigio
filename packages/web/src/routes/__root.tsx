import { createRootRoute, HeadContent, Scripts } from "@tanstack/react-router";
import { ToneMotionRoot } from "@/components/ui/motion-root";
import { ToneToaster } from "@/components/ui/toaster";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Vestigio" },
    ],
    links: [{ rel: "stylesheet", href: appCss }],
  }),
  shellComponent: RootDocument,
});

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <head>
        <HeadContent />
      </head>
      <body>
        <ToneMotionRoot>{children}</ToneMotionRoot>
        <ToneToaster />
        <Scripts />
      </body>
    </html>
  );
}
