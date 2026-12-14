"use client";

import { Component, type ReactNode } from "react";

/** Whatever a page holds, and whether or not its code loads, the route stays: shows `fallback` after an error below. */
export class EditorBoundary extends Component<{ onError?: () => void; fallback?: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onError?.();
  }
  render() {
    return this.state.failed ? (this.props.fallback ?? null) : this.props.children;
  }
}
