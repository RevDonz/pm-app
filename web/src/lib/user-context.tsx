"use client";

import { createContext, useContext } from "react";
import type { User } from "./types";

const UserContext = createContext<User | null>(null);

export const UserProvider = UserContext.Provider;

/** The signed-in user. Only usable below the (app) layout, which guarantees one. */
export function useUser(): User {
  const u = useContext(UserContext);
  if (!u) throw new Error("useUser outside (app) layout");
  return u;
}
