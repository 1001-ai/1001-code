import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, InboxIcon, PlusIcon } from "lucide-react";

import { useInboxAgent } from "../../state/inboxAgent";
import { ProjectFavicon } from "../ProjectFavicon";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";

export function ProjectBreadcrumbMenu({
  project,
  name,
  threadId,
  onNewThread,
}: {
  project: EnvironmentProject;
  name: string;
  threadId: ThreadId;
  onNewThread: () => void;
}) {
  const gt = useGT();
  return (
    <Menu>
      <MenuTrigger
        aria-label={name}
        render={
          <button
            type="button"
            className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:text-foreground"
          />
        }
      >
        <ProjectFavicon project={project} className="size-3.5" />
        <MiddleTruncate data-slot="workspace-breadcrumb-text" value={name} variant="cap-aligned" />
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
      </MenuTrigger>
      <MenuPopup align="start">
        <InboxMenuItem project={project} threadId={threadId} />
        <MenuItem onClick={onNewThread}>
          <PlusIcon aria-hidden />
          {gt`New thread`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

// Subscribe to the environment's thread list only while the popup is mounted.
function InboxMenuItem({ project, threadId }: { project: EnvironmentProject; threadId: ThreadId }) {
  const gt = useGT();
  const inbox = useInboxAgent({ environmentId: project.environmentId, projectId: project.id });
  const current = inbox.threadId === threadId;
  return (
    <MenuItem
      aria-current={current ? "page" : undefined}
      disabled={current || inbox.threadId === null}
      onClick={inbox.open}
    >
      <InboxIcon aria-hidden />
      {gt`Inbox`}
    </MenuItem>
  );
}
