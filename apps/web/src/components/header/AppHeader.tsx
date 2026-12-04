"use client";
// App header. `desk` variant (HC-SH-001..008, 011, 013, 014) and `default` variant with text tabs
// (HC-SH-015..021). Settings menu HC-SH-022 / 026; account menu HC-SH-020.
import {
  Bell,
  Button,
  CreditCard,
  DollarSign,
  Gem,
  Globe,
  Info,
  KeyRound,
  ShieldCheck,
  Layers,
  LogOut,
  Mail,
  MessageCircle,
  Moon,
  Pause,
  Percent,
  Plug,
  Rocket,
  Rows2,
  Rows3,
  Settings,
  Smartphone,
  Sun,
  User as UserIcon,
  Users,
  Zap,
  cn,
  useDensity,
  useTheme,
} from "@hapiecoin/ui";
import type { User } from "@hapiecoin/schema";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { useAutopilotInPlan } from "@/lib/api/billing";
import { useMe, useSettings } from "@/lib/api/queries";
import { ASSET_META, useUiStore } from "@/lib/store";
import { useMounted } from "@/lib/use-mounted";
import { CommandPalette, PaletteButton } from "@/components/shell/CommandPalette";
import { Logo } from "@/components/shell/Logo";
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "@/components/shell/Menu";
import { ThemeToggle } from "@/components/shell/ThemeToggle";
import { SUPPORT_EMAIL, SUPPORT_WHATSAPP } from "@/content/landing";
import { AssetSwitch, CurrencyToggle, ExchangeChip, FeedStatus, FuturesPrice } from "./widgets";
import { PlanBanner } from "./PlanBanner";
import { FlyerPopup } from "@/components/shell/FlyerPopup";
import { AlertsBell } from "@/components/alerts/AlertsBell";
import { HeaderStats } from "./HeaderStats";
import { ShortcutsDispatcher } from "@/components/shell/ShortcutsDispatcher";
import { Keyboard } from "@hapiecoin/ui";
import { AlertEngine } from "@/lib/alerts/AlertEngine";
import { useAlerts } from "@/lib/api/alerts";
import { useInstallState } from "@/lib/pwa/install";
import { alertCounts } from "@hapiecoin/schema";

export const AVATAR_ICON = { rocket: Rocket, diamond: Gem, lightning: Zap } as const;

export function Avatar({ avatar, className }: { avatar: User["avatar"]; className?: string }) {
  const Icon = AVATAR_ICON[avatar];
  return <Icon className={cn("size-4", className)} aria-hidden="true" />;
}

const TABS = [
  { href: "/desk", label: "Desk", active: (p: string) => p === "/desk" },
  { href: "/autopilot", label: "Autopilot", active: (p: string) => p.startsWith("/autopilot") },
  { href: "/analytics", label: "Market Analytics", active: (p: string) => p.startsWith("/analytics") || p.startsWith("/terminal") },
  { href: "/plans", label: "Plans", active: (p: string) => p.startsWith("/plans") },
  { href: "/invite", label: "Invite", active: (p: string) => p.startsWith("/invite") },
] as const;

function AdminChip() {
  return (
    <a
      href="/admin/users"
      title="Admin console"
      data-testid="admin-chip"
      className="rounded-sm border border-border px-1.5 py-px font-mono text-3xs uppercase tracking-[0.1em] text-muted-foreground hover:text-foreground"
    >
      Admin
    </a>
  );
}

function SettingsMenu({ user }: { user: User }) {
  const [open, setOpen] = useState(false);
  const { data: me } = useMe(); // the 2FA flag moves while the app is open (HC-SH-129)
  const openDialog = useUiStore((s) => s.openDialog);
  const requestTour = useUiStore((s) => s.requestTour);
  const setPaletteOpen = useUiStore((s) => s.setPaletteOpen);
  const { data: settings } = useSettings();
  const { data: alerts } = useAlerts();
  const armedAlerts = alertCounts(alerts ?? []).armed;
  const theme = useTheme();
  const mounted = useMounted();
  const resolvedTheme = mounted ? theme.resolvedTheme : "dark"; // stored theme is browser-only (hydration)
  const { toggleTheme } = theme;
  const densityCtx = useDensity();
  const density = mounted ? densityCtx.density : "comfortable";
  const { toggleDensity } = densityCtx;
  const install = useInstallState();
  const pick = (kind: Parameters<typeof openDialog>[0]) => {
    setOpen(false);
    openDialog(kind);
  };
  return (
    <div className="relative">
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        title="Settings"
        aria-label="Settings"
        aria-haspopup="menu"
        aria-expanded={open}
        data-tour="settings-menu"
        data-testid="settings-gear"
        onClick={() => setOpen((o) => !o)}
      >
        <Settings className="size-4" aria-hidden="true" />
      </Button>
      <Menu open={open} onClose={() => setOpen(false)} label="Settings" testId="settings-menu">
        <MenuLabel>Account</MenuLabel>
        <MenuItem onSelect={() => pick("profile")} testId="menu-profile">
          <UserIcon /> My Profile
        </MenuItem>
        <MenuItem href="/plans" onSelect={() => setOpen(false)}>
          <CreditCard /> My plan
        </MenuItem>
        <MenuItem href="/invite" onSelect={() => setOpen(false)}>
          <Users /> Invite friends
        </MenuItem>
        <MenuItem onSelect={() => pick("public")} testId="menu-public">
          <Globe /> Public page
        </MenuItem>
        {user.role === "admin" ? (
          <>
            <MenuSeparator />
            <MenuLabel>Admin</MenuLabel>
            <MenuItem href="/admin/users" onSelect={() => setOpen(false)} testId="menu-admin-users"><Users /> User Management</MenuItem>
            <MenuItem href="/admin/plans" onSelect={() => setOpen(false)}><CreditCard /> Subscription Plans</MenuItem>
            <MenuItem href="/admin/pricing" onSelect={() => setOpen(false)}><DollarSign /> Menu Pricing</MenuItem>
            <MenuItem href="/admin/coupons" onSelect={() => setOpen(false)}><Percent /> Coupon Codes</MenuItem>
            <MenuItem href="/admin/subscriptions" onSelect={() => setOpen(false)}><Layers /> User Subscriptions</MenuItem>
            <MenuItem href="/admin/banners" onSelect={() => setOpen(false)}><Bell /> Banners</MenuItem>
            <MenuItem href="/admin/emails" onSelect={() => setOpen(false)}><Plug /> Promotional Emails</MenuItem>
          </>
        ) : null}
        <MenuSeparator />
        <MenuLabel>Preferences</MenuLabel>
        <MenuItem onSelect={() => pick("api")} testId="menu-api">
          <KeyRound /> API Settings
        </MenuItem>
        <MenuItem onSelect={() => pick("currency")} value={settings?.currency} testId="menu-currency">
          <DollarSign /> Currency Settings
        </MenuItem>
        <MenuItem onSelect={() => pick("lot")} testId="menu-lot">
          <Layers /> Lot Size Settings
        </MenuItem>
        <MenuItem onSelect={() => pick("pnl")} value={settings ? (settings.pnlBasis === "bid_ask" ? "bid/ask" : "mark") : undefined} testId="menu-pnl">
          <Percent /> P&amp;L Settings
        </MenuItem>
        <MenuItem onSelect={() => pick("mindful")} value={settings ? (settings.mindful.enabled ? `${settings.mindful.pauseSeconds} s` : "off") : undefined} testId="menu-mindful">
          <Pause /> Mindful trading
        </MenuItem>
        <MenuItem onSelect={() => pick("security")} value={(me ?? user).twoFactorEnabled ? "2FA on" : "2FA off"} testId="menu-security">
          <ShieldCheck /> Security
        </MenuItem>
        <MenuItem onSelect={() => pick("exchanges")} testId="menu-exchanges">
          <Plug /> Exchange Setup
        </MenuItem>
        <MenuItem onSelect={() => pick("alerts")} value={`${armedAlerts} armed`} testId="menu-alerts">
          <Bell /> Alerts
        </MenuItem>
        <MenuItem onSelect={() => pick("shortcuts")} value="?" testId="menu-shortcuts">
          <Keyboard /> Keyboard shortcuts
        </MenuItem>
        {install === "ready" || install === "ios" ? (
          <MenuItem onSelect={() => pick("install")} value={install === "ios" ? "iPhone" : "Ready"} testId="menu-install">
            <Smartphone /> Install app
          </MenuItem>
        ) : null}
        <MenuItem onSelect={() => { setOpen(false); toggleDensity(); }} value={density}>
          {density === "compact" ? <Rows3 /> : <Rows2 />} Density
        </MenuItem>
        <MenuItem onSelect={() => { setOpen(false); setPaletteOpen(true); }} value="Ctrl K" testId="menu-palette">
          <Zap /> Command palette
        </MenuItem>
        <MenuItem href="/analytics" onSelect={() => setOpen(false)}>
          <Gem /> Market Analytics
        </MenuItem>
        <MenuItem onSelect={() => { setOpen(false); requestTour(); }} testId="menu-tour">
          <Info /> Take a tour
        </MenuItem>
        <MenuItem onSelect={() => { setOpen(false); toggleTheme(); }}>
          {resolvedTheme === "dark" ? <Sun /> : <Moon />} {resolvedTheme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
        </MenuItem>
        <MenuSeparator />
        <MenuLabel>Support</MenuLabel>
        <MenuItem href={`mailto:${SUPPORT_EMAIL}`} external>
          <Mail /> Email Us
        </MenuItem>
        <MenuItem href={SUPPORT_WHATSAPP.href} external>
          <MessageCircle /> WhatsApp Us
        </MenuItem>
        <MenuSeparator />
        <MenuItem onSelect={() => pick("logout")} danger testId="menu-logout">
          <LogOut /> Logout
        </MenuItem>
        <span className="sr-only">{user.email}</span>
      </Menu>
    </div>
  );
}

function AccountMenu({ user }: { user: User }) {
  const [open, setOpen] = useState(false);
  const openDialog = useUiStore((s) => s.openDialog);
  return (
    <div className="relative">
      <button
        type="button"
        title={user.name}
        aria-label="Account"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="account-avatar"
        onClick={() => setOpen((o) => !o)}
        className="grid size-7 place-items-center rounded-full border border-border bg-muted text-foreground hover:bg-surface-3"
      >
        <Avatar avatar={user.avatar} />
      </button>
      <Menu open={open} onClose={() => setOpen(false)} label="Account" testId="account-menu">
        <div className="px-2 pt-2 pb-1">
          <b className="block text-[13px]">{user.name}</b>
          <span className="text-2xs text-muted-foreground">{user.email}</span>
        </div>
        <MenuLabel>Account</MenuLabel>
        <MenuItem onSelect={() => { setOpen(false); openDialog("profile"); }}>
          <UserIcon /> My Profile
        </MenuItem>
        <MenuItem href="/plans" onSelect={() => setOpen(false)}>
          <CreditCard /> My plan
        </MenuItem>
        <MenuItem href="/invite" onSelect={() => setOpen(false)}>
          <Users /> Invite friends
        </MenuItem>
        <MenuItem onSelect={() => { setOpen(false); openDialog("public"); }}>
          <Globe /> Public page
        </MenuItem>
        <MenuSeparator />
        <MenuItem onSelect={() => { setOpen(false); openDialog("logout"); }} danger testId="account-logout">
          <LogOut /> Logout
        </MenuItem>
      </Menu>
    </div>
  );
}

export interface AppHeaderProps {
  variant: "desk" | "default";
  /** Session user from the server (protected routes); public routes pass null and rely on useMe. */
  initialUser?: User | null;
}

export function AppHeader({ variant, initialUser = null }: AppHeaderProps) {
  const pathname = usePathname() ?? "/";
  const { data: me } = useMe();
  const user = me ?? initialUser;
  const isAdmin = user?.role === "admin";
  // HC-SH-148: no Autopilot tab under a plan without it (the status bar keeps its link while a trade is open)
  const autopilot = useAutopilotInPlan(user);
  const asset = useUiStore((s) => s.asset);

  if (variant === "desk" && user) {
    return (
      <>
        <header
          data-testid="app-header"
          data-variant="desk"
          className="flex h-[50px] items-center gap-2 border-b border-border bg-header-bg px-2 text-header-fg md:gap-4 md:px-4"
        >
          <div className="flex items-center gap-2">
            <Logo href="/desk" sub="Desk" />
            {isAdmin ? <AdminChip /> : null}
          </div>
          <AssetSwitch />
          <span className="hidden h-6 w-px bg-border md:block" aria-hidden="true" />
          <FuturesPrice />
          <HeaderStats />
          <span className="sr-only">{ASSET_META[asset].name}</span>
          <span className="flex-1" />
          <FeedStatus />
          <span className="hidden h-6 w-px bg-border md:block" aria-hidden="true" />
          <span className="hidden md:contents">
            <ExchangeChip />
            <CurrencyToggle />
          </span>
          <AlertsBell />
          <span className="hidden md:contents">
            <ThemeToggle />
          </span>
          <PaletteButton className="hidden lg:inline-flex" />
          <SettingsMenu user={user} />
          <AccountMenu user={user} />
        </header>
        <PlanBanner />
        <FlyerPopup />
        <AlertEngine />
        <ShortcutsDispatcher />
        <CommandPalette loggedIn referralCode={user.referralCode} admin={user.role === "admin"} />
      </>
    );
  }

  return (
    <>
      <header
        data-testid="app-header"
        data-variant="default"
        className="flex h-[50px] items-center gap-2 border-b border-border bg-header-bg px-4 text-header-fg md:gap-6"
      >
        <div className="flex items-center gap-2">
          <Logo href={user ? "/desk" : "/"} />
          {isAdmin ? <AdminChip /> : null}
        </div>
        <nav aria-label="Primary" className="flex min-w-0 flex-1 items-center gap-1 self-stretch overflow-x-auto whitespace-nowrap [scrollbar-width:none] md:flex-none md:overflow-visible">
          {(user ? TABS.filter((t) => autopilot || t.href !== "/autopilot") : [{ href: "/", label: "Home", active: (p: string) => p === "/" }, TABS.find((t) => t.href === "/analytics")!]).map((t) => {
            const on = t.active(pathname);
            return (
              <a
                key={t.href}
                href={t.href}
                aria-current={on ? "page" : undefined}
                className={cn(
                  "-mb-px flex h-full items-center border-b-2 px-2.5 text-[13px]",
                  on ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {t.label}
              </a>
            );
          })}
          {user && isAdmin ? (
            <a
              href="/admin/users"
              aria-current={pathname.startsWith("/admin") ? "page" : undefined}
              className={cn(
                "-mb-px flex h-full items-center border-b-2 px-2.5 text-[13px]",
                pathname.startsWith("/admin") ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              Admin
            </a>
          ) : null}
        </nav>
        {/* on a phone the tabs take the room and scroll (GAPS #151); from md the spacer pushes the buttons right */}
        <span className="hidden flex-1 md:block" />
        {user ? <AlertsBell /> : null}
        <ThemeToggle />
        <PaletteButton className="hidden lg:inline-flex" />
        {user ? (
          <>
            <AlertEngine />
            <ShortcutsDispatcher />
            <SettingsMenu user={user} />
            <AccountMenu user={user} />
          </>
        ) : (
          <Button asChild size="sm">
            <a href="/auth" data-testid="header-sign-in">
              Sign In
            </a>
          </Button>
        )}
      </header>
      <CommandPalette loggedIn={!!user} referralCode={user?.referralCode ?? null} admin={user?.role === "admin"} />
    </>
  );
}
