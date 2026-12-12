"use client";

import Link from "next/link";
import { forwardRef, type AnchorHTMLAttributes } from "react";
import { isTempItem } from "@/components/board/useCreateItem";
import type { Item } from "@/lib/types";

export interface TaskLinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  item: Item;
  href: string;
  /** A plain click opens the task from the live URL instead of following `href`. */
  onOpen?: (item: Item) => void;
  /** Its only description: not `aria-describedby`, which an open Tooltip would add its own words to. */
  describedBy?: string;
}

/** The link to a task; a task the api has not answered for yet is plain text (it has no page to open). */
export const TaskLink = forwardRef<HTMLAnchorElement, TaskLinkProps>(function TaskLink({ item, href, onOpen, describedBy, children, ...rest }, ref) {
  if (isTempItem(item))
    return (
      <span className={rest.className} style={rest.style} aria-busy>
        {children}
      </span>
    );
  return (
    <Link
      ref={ref}
      href={href}
      scroll={false}
      prefetch={false}
      onNavigate={
        onOpen &&
        ((e) => {
          e.preventDefault();
          onOpen(item);
        })
      }
      {...rest}
      aria-describedby={describedBy}
    >
      {children}
    </Link>
  );
});
