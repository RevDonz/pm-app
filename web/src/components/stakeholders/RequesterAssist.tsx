"use client";

import { useEffect, useState } from "react";
import { isNewEmail, useRememberStakeholder, useStakeholders, type Stakeholder } from "@/lib/stakeholders";
import { useUser } from "@/lib/user-context";
import { RememberCheckbox } from "./RememberCheckbox";

export interface RequesterState {
  list: Stakeholder[];
  /** Set while the admin's checkbox is ticked: saves the email; resolves to null or what went wrong. */
  remember?: (email: string) => Promise<string | null>;
}

const NONE: Stakeholder[] = [];

/**
 * The "req:" side of quick add: hands the stakeholder list up for the suggestions and shows an admin the checkbox for a
 * typed email that is not in the list. Mounted only while the line has "req:", so other lines fetch nothing.
 */
export function RequesterAssist({ email, onChange }: { email: string | undefined; onChange: (s: RequesterState) => void }) {
  const admin = useUser().role === "admin";
  const list = useStakeholders().data ?? NONE;
  const save = useRememberStakeholder();
  const [checked, setChecked] = useState(false);
  const offer = admin && !!email && isNewEmail(list, email);
  const on = offer && checked;
  useEffect(() => {
    onChange({ list, remember: on ? (addr) => save("", addr) : undefined });
    // `save` is a new function each render; the query client behind it is not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, on, onChange]);
  return offer ? <RememberCheckbox checked={checked} onChange={setChecked} /> : null;
}
