'use strict';

/**
 * Settings → Fabric → Contracts (Settings page only): Passport's own contract,
 * always, then every federation and application contract it has a part in
 * (`utils/contractIndex.ts`). Each row opens to what Passport holds of it.
 */

import React, { useMemo, useState } from 'react';
import { Button, Input, Label, List, Message } from 'semantic-ui-react';
import { filterContracts, type ContractEntry, type ContractRole } from '../utils/contractIndex';
import { truncateMiddle } from './settings/truncateMiddle';

type Props = {
  entries: ContractEntry[];
  /** Open Messages (Create, Import, and the Passport contract's audit trail). */
  onOpenMessages: () => void;
  /** Messages held in the Passport contract, for the button; null while locked. */
  messageCount: number | null;
  /** Open one held message in Messages. */
  onOpenMessage: (id: string) => void;
  onCopy?: (text: string) => void;
};

const ROLE_LABELS: Record<ContractRole, { text: string; color?: 'green' | 'teal' | 'orange' | 'grey' }> = {
  owner: { text: 'Yours', color: 'teal' },
  member: { text: 'Member', color: 'green' },
  invited: { text: 'Invited', color: 'orange' },
  declined: { text: 'Declined', color: 'grey' },
  participant: { text: 'Messages held' }
};

const KIND_LABELS: Record<ContractEntry['kind'], string> = {
  passport: 'Local contract',
  federation: 'Federation',
  application: 'Application contract'
};

const quiet: React.CSSProperties = { color: 'rgba(0, 0, 0, 0.6)', fontSize: '0.85em' };
const mono: React.CSSProperties = { fontFamily: 'monospace', fontSize: '0.85em', wordBreak: 'break-all' };

function when (iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

function Details (props: { entry: ContractEntry } & Omit<Props, 'entries'>): React.ReactElement {
  const { entry, onOpenMessage, onCopy } = props;
  const f = entry.federation;
  return (
    <div style={{ marginTop: '0.6em' }} aria-label={`Contract ${entry.name || entry.id}`}>
      <div style={mono}>
        {entry.id}
        {onCopy ? (
          <Button size="mini" basic icon="copy" title="Copy contract id" aria-label="Copy contract id" style={{ marginLeft: '0.5em' }} onClick={() => onCopy(entry.id)} />
        ) : null}
      </div>
      {entry.kind === 'passport' ? (
        <>
          <p style={{ ...quiet, margin: '0.5em 0' }}>
            This device&rsquo;s own signed chain: {entry.frames} {entry.frames === 1 ? 'entry' : 'entries'}, {entry.created} created {entry.created === 1 ? 'message' : 'messages'}. It holds every message you create or import, and every account and nickname: open Messages for its audit trail.
          </p>
        </>
      ) : null}
      {f ? (
        <List size="small" style={{ margin: '0.5em 0' }}>
          <List.Item><strong>Signers:</strong> {f.threshold != null ? `${f.threshold} of ${f.signers}` : f.signers}</List.Item>
          {f.network ? <List.Item><strong>Network:</strong> {f.network}</List.Item> : null}
          {f.vaultAddress ? <List.Item><strong>Vault:</strong> <span style={mono}>{f.vaultAddress}</span></List.Item> : null}
          <List.Item>
            <strong>Withdrawals:</strong> {f.withdrawals}{f.pendingWithdrawals ? ` (${f.pendingWithdrawals} waiting for signatures)` : ''}
          </List.Item>
          {f.memberKey ? <List.Item><strong>Your member key:</strong> <span style={mono} title={f.memberKey}>{truncateMiddle(f.memberKey, 10, 8)}</span></List.Item> : null}
        </List>
      ) : null}
      {entry.kind !== 'passport' ? (
        entry.messages.length ? (
          <List divided size="small" aria-label={`Messages of ${entry.name || entry.id}`}>
            {entry.messages.map((m) => (
              <List.Item key={m.id}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5em' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div>{m.title || m.label}</div>
                    <div style={quiet}>{m.label}{m.at ? ` · ${when(m.at)}` : ''}</div>
                  </div>
                  <Button size="mini" basic content="Open" aria-label={`Open ${m.title || m.label}`} onClick={() => onOpenMessage(m.id)} />
                </div>
              </List.Item>
            ))}
          </List>
        ) : <p style={quiet}>Passport holds no messages of it.</p>
      ) : null}
    </div>
  );
}

export default function ContractsPanel (props: Props): React.ReactElement {
  const { entries } = props;
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const shown = useMemo(() => filterContracts(entries, query), [entries, query]);
  return (
    <div>
      <p style={{ ...quiet, marginTop: 0 }}>
        Your Passport contract, and every federation and application contract you have a part in: federations you were invited to, and contracts a message you imported or created names.
      </p>
      <Button
        icon="inbox"
        content={props.messageCount ? `Messages (${props.messageCount})` : 'Messages'}
        disabled={props.messageCount == null}
        onClick={props.onOpenMessages}
        style={{ marginBottom: '0.75em' }}
      />
      {entries.length > 1 ? (
        <Input
          fluid
          icon="search"
          size="small"
          aria-label="Search contracts"
          placeholder="Search by name, id, or message…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ marginBottom: '0.75em' }}
        />
      ) : null}
      {!entries.length ? <Message size="small">Unlock Passport to see its contracts.</Message> : null}
      {entries.length && !shown.length ? <p style={quiet}>Nothing matches your search.</p> : null}
      <List divided relaxed aria-label="Contracts">
        {shown.map((entry) => {
          const role = ROLE_LABELS[entry.role];
          const isOpen = open === entry.id;
          return (
            <List.Item key={entry.id}>
              <div
                role="button"
                tabIndex={0}
                aria-expanded={isOpen}
                aria-label={entry.name || `${KIND_LABELS[entry.kind]} ${entry.id.slice(0, 12)}`}
                onClick={() => setOpen(isOpen ? null : entry.id)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(isOpen ? null : entry.id); } }}
                style={{ display: 'flex', alignItems: 'center', gap: '0.5em', cursor: 'pointer' }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <strong>{entry.name || truncateMiddle(entry.id, 10, 8)}</strong>
                  <div style={quiet}>
                    {KIND_LABELS[entry.kind]}
                    {entry.kind !== 'passport' && entry.messages.length ? ` · ${entry.messages.length} ${entry.messages.length === 1 ? 'message' : 'messages'}` : ''}
                    {entry.lastAt ? ` · ${when(entry.lastAt)}` : ''}
                  </div>
                </div>
                <Label size="mini" color={role.color}>{role.text}</Label>
              </div>
              {isOpen ? <Details entry={entry} {...props} /> : null}
            </List.Item>
          );
        })}
      </List>
    </div>
  );
}
