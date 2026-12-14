import type { ReactElement, ReactNode } from "react";
export default function AccountEntry(props: {
  language?: string;
  onLogin: (issuer: string) => Promise<void> | void;
  mode?: "login" | "register";
  disabled?: boolean;
  loginVisual?: ReactNode;
}): ReactElement;
