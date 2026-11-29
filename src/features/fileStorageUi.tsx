'use strict';

import React from 'react';
import { MarketAgentPanel } from '../UIElements/MarketAgentPanel';
import { PageIndexPanel } from '../UIElements/PageIndexPanel';
import type { SettingsMenuItem, SettingsSectionId } from '../UIElements/settings/SettingsMenu';

const leadStyle: React.CSSProperties = {
  margin: '0 0 0.75em',
  color: 'rgba(0, 0, 0, 0.72)',
  fontSize: '0.9em'
};

export function fileStorageMenuItems (): SettingsMenuItem[] {
  return [
    {
      id: 'pages',
      title: 'Pages',
      blurb: 'Captured on this device',
      icon: 'file alternate outline'
    },
    {
      id: 'budget',
      title: 'Budget',
      blurb: 'Plans for paid blobs',
      icon: 'bolt'
    }
  ];
}

function PagesSection (): React.ReactElement {
  return (
    <>
      <h4 style={{ margin: '0 0 0.75em' }}>Page index</h4>
      <p style={leadStyle}>
        Pages this Passport has captured as Fabric blob trees. Peers locate chunks by Tree root and blob hash only; titles and URLs never leave this device.
      </p>
      <PageIndexPanel />
    </>
  );
}

function BudgetSection (): React.ReactElement {
  return (
    <>
      <h4 style={{ margin: '0 0 0.75em' }}>Budget agent</h4>
      <p style={leadStyle}>
        Set a sats budget and let Passport plan the cheapest / nearest / most reliable provider per blob. Paid blobs wait for a funder; free blobs are requested at once.
      </p>
      <MarketAgentPanel />
    </>
  );
}

export function FileStorageSection (props: { section: SettingsSectionId }): React.ReactElement | null {
  if (props.section === 'pages') return <PagesSection />;
  if (props.section === 'budget') return <BudgetSection />;
  return null;
}
