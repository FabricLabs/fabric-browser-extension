'use strict';

import React from 'react';
import { Button, Label, List } from 'semantic-ui-react';
import { truncateMiddle } from './truncateMiddle';

export type AccountRow = {
  /** `pairKey` of the account. */
  key: string;
  name: string;
  account: number;
  network: string;
  /** Identity id (bech32), when known. */
  id: string;
  isCurrent: boolean;
};

type Props = {
  accounts: AccountRow[];
  /** Whether a Passport exists on this device. */
  hasPassport: boolean;
  onRename: (key: string) => void;
  onDetails: (key: string) => void;
  onAdd: () => void;
};

const helpStyle: React.CSSProperties = { margin: '0 0 0.75em', color: 'rgba(0, 0, 0, 0.62)', fontSize: '0.9em' };

export default function AccountsSection (props: Props): React.ReactElement {
  const { accounts, hasPassport, onRename, onDetails, onAdd } = props;
  return (
    <>
      <h4 style={{ margin: '0 0 0.75em' }}>Accounts</h4>
      <p style={helpStyle}>
        Each account is its own identity and wallet, derived from your master key. Names stay on this device.
      </p>
      {!hasPassport ? (
        <p style={helpStyle}>There is no Passport on this device yet. Open Passport from the toolbar to create or restore one.</p>
      ) : (
        <>
          <List divided relaxed aria-label="Accounts">
            {accounts.map((a) => (
              <List.Item key={a.key} data-account-key={a.key}>
                <List.Content floated="right">
                  <Button size="mini" basic content="Rename" aria-label={`Rename ${a.name}`} onClick={() => onRename(a.key)} />
                  <Button size="mini" basic content="Details" aria-label={`Details for ${a.name}`} onClick={() => onDetails(a.key)} />
                </List.Content>
                <List.Content>
                  <List.Header>
                    {a.name}
                    {a.isCurrent ? <Label size="mini" color="green" style={{ marginLeft: '0.5em' }}>Current</Label> : null}
                  </List.Header>
                  <List.Description style={{ fontSize: '0.85em', color: 'rgba(0, 0, 0, 0.6)' }}>
                    #{a.account} · {a.network}
                    {a.id ? <> · <code title={a.id}>{truncateMiddle(a.id)}</code></> : null}
                  </List.Description>
                </List.Content>
              </List.Item>
            ))}
          </List>
          <Button size="small" primary icon="plus" content="Add account" onClick={onAdd} />
        </>
      )}
    </>
  );
}
