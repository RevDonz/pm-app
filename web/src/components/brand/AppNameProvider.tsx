"use client";

import { createContext, useContext } from "react";
import { DEFAULT_APP_NAME } from "@/lib/appName";

const Ctx = createContext(DEFAULT_APP_NAME);

export const AppNameProvider = Ctx.Provider;

/** The app's visible name in client components. */
export const useAppName = () => useContext(Ctx);
