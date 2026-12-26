'use strict';

import React, { useEffect, useState } from 'react';
import { Button, Message } from 'semantic-ui-react';
import './settings.css';
import { PASSPORT_EXTENSION_VERSION } from '../../constants/extensionVersion';
import { FileStorageSection, fileStorageMenuItems } from '../../features/fileStorage';
import AboutSection from './AboutSection';
import AccountsSection, { type AccountRow } from './AccountsSection';
import BitcoinNodesSection from './BitcoinNodesSection';
import DeveloperSection from './DeveloperSection';
import FabricRelaySection from './FabricRelaySection';
import { readRelay, relayLabel } from './fabricRelay';
import LockSection from './LockSection';
import type { BitcoinNode, FabricNode } from './nodeCatalog';
import type { LightClientNode } from '../../utils/spvClient';
import SecuritySection from './SecuritySection';
import SettingsMenu, { type SettingsMenuItem, type SettingsSectionId } from './SettingsMenu';

type Props = {
  autoLockTimer: number;
  onAutoLockTimer: (minutes: number) => void;
  unlocked: boolean;
  onLock: () => void;
  bitcoinNodes: BitcoinNode[];
  onBitcoinNodes: (nodes: BitcoinNode[]) => void;
  lightClientNodes: LightClientNode[];
  onLightClientNodes: (nodes: LightClientNode[]) => void;
  xpubQueryToken: string;
  onXpubQueryToken: (token: string) => void;
  fabricNodes: FabricNode[];
  onFabricNodes: (nodes: FabricNode[]) => void;
  developerMode: boolean;
  onDeveloperMode: (on: boolean) => void;
  shareAlias: boolean;
  onShareAlias: (share: boolean) => void;
  /** The default identity's nickname, if it has one. */
  alias: string | null;
  pairingHubs: string[];
  signersDisabled: boolean;
  canExport: boolean;
  onExport: () => void;
  onClearData: () => void;
  onBack: () => void;
  /**
   * `popup`: a menu that opens one section at a time (default).
   * `page`: the options page in a tab, with every section in a sidebar.
   */
  layout?: 'popup' | 'page';
  /** Full-page only: the accounts list. */
  accounts?: {
    rows: AccountRow[];
    hasPassport: boolean;
    onRename: (key: string) => void;
    onDetails: (key: string) => void;
    onAdd: () => void;
  };
  /** Full-page only: linked sites and peers. */
  peers?: React.ReactNode;
  /** Full-page only: Messages and the contracts Passport has a part in (in the Fabric section). */
  contracts?: React.ReactNode;
  /** Popup only: open these settings in a browser tab. */
  onOpenInTab?: () => void;
};

function bitcoinBlurb (nodes: BitcoinNode[], lightClients: LightClientNode[]): string {
  const edges = nodes.filter((n) => n.kind === 'edge').length;
  const spv = lightClients.filter((n) => n.isActive).length;
  return `${edges} edge ${edges === 1 ? 'node' : 'nodes'} · ${spv} light ${spv === 1 ? 'client' : 'clients'}`;
}

function menuItems (props: Props): SettingsMenuItem[] {
  const page: SettingsMenuItem[] = [];
  if (props.accounts) {
    const n = props.accounts.rows.length;
    page.push({
      id: 'accounts',
      title: 'Accounts',
      blurb: props.accounts.hasPassport ? `${n} ${n === 1 ? 'account' : 'accounts'}` : 'No Passport yet',
      icon: 'id badge'
    });
  }
  if (props.peers) {
    page.push({ id: 'peers', title: 'Peers & sites', blurb: 'Linked sites, sessions, and peers', icon: 'world' });
  }
  return [
    ...page,
    {
      id: 'lock',
      title: 'Lock',
      blurb: props.autoLockTimer === 0 ? 'Auto-lock off' : `${props.autoLockTimer} min of inactivity`,
      icon: 'lock'
    },
    {
      id: 'security',
      title: 'Security',
      blurb: 'Signers, backup, and erase',
      icon: 'shield alternate'
    },
    {
      id: 'bitcoin',
      title: 'Bitcoin',
      blurb: bitcoinBlurb(props.bitcoinNodes, props.lightClientNodes),
      icon: 'bitcoin'
    },
    {
      id: 'fabric',
      title: 'Fabric',
      blurb: `Relay: ${relayLabel(readRelay(props.fabricNodes))}`,
      icon: 'sitemap'
    },
    {
      id: 'developer',
      title: 'Developer',
      blurb: props.developerMode ? 'Developer Mode on' : 'Developer Mode off',
      icon: 'code'
    },
    ...fileStorageMenuItems(),
    {
      id: 'about',
      title: 'About',
      blurb: PASSPORT_EXTENSION_VERSION,
      icon: 'info circle'
    }
  ];
}

const SECTION_IDS: SettingsSectionId[] = ['accounts', 'peers', 'lock', 'security', 'bitcoin', 'fabric', 'developer', 'pages', 'budget', 'about'];

/** A section id from a location hash (`#bitcoin`), or null. */
export function sectionFromHash (hash: string, items: SettingsMenuItem[]): SettingsSectionId | null {
  const id = String(hash || '').replace(/^#\/?/, '') as SettingsSectionId;
  return SECTION_IDS.includes(id) && items.some((i) => i.id === id) ? id : null;
}

function SectionBody (props: Props & { section: SettingsSectionId }): React.ReactElement {
  const { section } = props;
  return (
    <>
      {section === 'accounts' && props.accounts && (
        <AccountsSection
          accounts={props.accounts.rows}
          hasPassport={props.accounts.hasPassport}
          onRename={props.accounts.onRename}
          onDetails={props.accounts.onDetails}
          onAdd={props.accounts.onAdd}
        />
      )}
      {section === 'peers' && props.peers ? (
        <>
          <h4 style={{ margin: '0 0 0.75em' }}>Peers &amp; sites</h4>
          {props.peers}
        </>
      ) : null}
      {section === 'lock' && (
        <LockSection
          minutes={props.autoLockTimer}
          unlocked={props.unlocked}
          onMinutes={props.onAutoLockTimer}
          onLock={props.onLock}
        />
      )}
      {section === 'security' && (
        <SecuritySection
          pairingHubs={props.pairingHubs}
          signersDisabled={props.signersDisabled}
          canExport={props.canExport}
          onExport={props.onExport}
          onClearData={props.onClearData}
        />
      )}
      {section === 'bitcoin' && (
        <BitcoinNodesSection
          nodes={props.bitcoinNodes}
          onNodes={props.onBitcoinNodes}
          lightClientNodes={props.lightClientNodes}
          onLightClientNodes={props.onLightClientNodes}
          xpubQueryToken={props.xpubQueryToken}
          onXpubQueryToken={props.onXpubQueryToken}
        />
      )}
      {section === 'fabric' && (
        <FabricRelaySection
          nodes={props.fabricNodes}
          onNodes={props.onFabricNodes}
          developerMode={props.developerMode}
          shareAlias={props.shareAlias}
          onShareAlias={props.onShareAlias}
          alias={props.alias}
          contracts={props.contracts}
        />
      )}
      {section === 'developer' && (
        <DeveloperSection developerMode={props.developerMode} onDeveloperMode={props.onDeveloperMode} />
      )}
      <FileStorageSection section={section} />
      {section === 'about' && <AboutSection />}
    </>
  );
}

/** The options page: every section in a sidebar, the open one beside it, kept in the location hash. */
function SettingsPage (props: Props): React.ReactElement {
  const items = menuItems(props);
  const initial = (): SettingsSectionId => {
    const fromHash = typeof window !== 'undefined' ? sectionFromHash(window.location.hash, items) : null;
    return fromHash || items[0].id;
  };
  const [section, setSection] = useState<SettingsSectionId>(initial);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onHash = () => {
      const next = sectionFromHash(window.location.hash, menuItems(props));
      if (next) setSection(next);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }); // re-bound each render so it sees the current sections

  // A section that goes away (e.g. File Storage off) falls back to the first.
  const open = items.some((i) => i.id === section) ? section : items[0].id;

  const choose = (id: SettingsSectionId) => {
    setSection(id);
    if (typeof window !== 'undefined' && window.history && typeof window.history.replaceState === 'function') {
      window.history.replaceState(null, '', `#${id}`);
    }
    if (typeof window !== 'undefined') window.scrollTo(0, 0);
  };

  return (
    <div className="passport-settings-page fade-in">
      <header className="passport-settings-page-header">
        <h1>Passport Settings</h1>
        <span className="passport-settings-version">{PASSPORT_EXTENSION_VERSION}</span>
      </header>
      <div className="passport-settings-page-body">
        <aside className="passport-settings-page-nav">
          <SettingsMenu items={items} onOpen={choose} active={open} />
        </aside>
        <main className="passport-settings-page-content" aria-label={items.find((i) => i.id === open)?.title}>
          <SectionBody {...props} section={open} />
        </main>
      </div>
    </div>
  );
}

export default function SettingsView (props: Props): React.ReactElement {
  const [section, setSection] = useState<SettingsSectionId | null>(null);

  if (props.layout === 'page') return <SettingsPage {...props} />;

  let body: React.ReactNode;
  if (section === null) {
    body = (
      <>
        <SettingsMenu items={menuItems(props)} onOpen={setSection} />
        <Button.Group vertical fluid style={{ marginTop: '1.25em' }}>
          {props.onOpenInTab ? (
            <Button basic icon="external" content="Open settings in a tab" onClick={props.onOpenInTab} />
          ) : null}
          <Button color="black" content="Back" onClick={props.onBack} />
        </Button.Group>
      </>
    );
  } else {
    body = (
      <>
        <div className="passport-settings-sticky">
          <Button
            type="button"
            basic
            size="small"
            icon="angle left"
            labelPosition="left"
            content="All settings"
            onClick={() => setSection(null)}
          />
        </div>
        <SectionBody {...props} section={section} />
      </>
    );
  }

  return (
    <Message className="fade-in">
      <Message.Header>Settings</Message.Header>
      <Message.Content>
        {body}
      </Message.Content>
    </Message>
  );
}
