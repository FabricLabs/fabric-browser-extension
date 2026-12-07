'use strict';

import React, { useState } from 'react';
import { Button, Message } from 'semantic-ui-react';
import './settings.css';
import { PASSPORT_EXTENSION_VERSION } from '../../constants/extensionVersion';
import { FileStorageSection, fileStorageMenuItems } from '../../features/fileStorage';
import AboutSection from './AboutSection';
import BitcoinNodesSection from './BitcoinNodesSection';
import DeveloperSection from './DeveloperSection';
import FabricRelaySection from './FabricRelaySection';
import { readRelay, relayLabel } from './fabricRelay';
import LockSection from './LockSection';
import type { BitcoinNode, FabricNode } from './nodeCatalog';
import SecuritySection from './SecuritySection';
import SettingsMenu, { type SettingsMenuItem, type SettingsSectionId } from './SettingsMenu';

type Props = {
  autoLockTimer: number;
  onAutoLockTimer: (minutes: number) => void;
  unlocked: boolean;
  onLock: () => void;
  bitcoinNodes: BitcoinNode[];
  onBitcoinNodes: (nodes: BitcoinNode[]) => void;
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
};

function nodeCount (n: number): string {
  if (n === 0) return 'No nodes';
  return `${n} ${n === 1 ? 'node' : 'nodes'}`;
}

function menuItems (props: Props): SettingsMenuItem[] {
  return [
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
      blurb: nodeCount(props.bitcoinNodes.length),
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

export default function SettingsView (props: Props): React.ReactElement {
  const [section, setSection] = useState<SettingsSectionId | null>(null);

  let body: React.ReactNode;
  if (section === null) {
    body = (
      <>
        <SettingsMenu items={menuItems(props)} onOpen={setSection} />
        <Button.Group vertical fluid style={{ marginTop: '1.25em' }}>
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

  return (
    <Message className="fade-in">
      <Message.Header>Settings</Message.Header>
      <Message.Content>
        {body}
      </Message.Content>
    </Message>
  );
}
