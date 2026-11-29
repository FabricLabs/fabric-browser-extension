'use strict';

import React, { useCallback, useEffect, useState } from 'react';
import { Button, Form, Message, Modal, TextArea } from 'semantic-ui-react';
import {
  FABRIC_PAYMENT_DISMISS,
  FABRIC_PAYMENTS_LIST,
  FABRIC_PENDING_PAYMENTS_KEY
} from '../constants/fabric402';
import type { PaymentRequest } from '../background/paymentRequests';
import { bolt11AmountSats } from '../utils/fabricHttp402';
import { describeSite } from '../utils/siteIdentity';
import { delegationCall } from './delegationApi';
import SiteName from './SiteName';

/**
 * A site answered HTTP 402 with a Lightning invoice. Passport shows it here,
 * in its own popup, never on the page: copy it, or open a Lightning wallet.
 */
export default function PaymentRequestPrompt (): React.ReactElement | null {
  const [requests, setRequests] = useState<PaymentRequest[]>([]);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const current = requests[0] || null;

  const pull = useCallback(() => {
    void delegationCall<{ requests?: PaymentRequest[] }>(FABRIC_PAYMENTS_LIST).then((res) => {
      setRequests(res && Array.isArray(res.requests) ? res.requests : []);
    });
  }, []);

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return undefined;
    pull();
    const onChange = (changes: { [key: string]: chrome.storage.StorageChange }, area: string) => {
      if (area === 'session' && changes[FABRIC_PENDING_PAYMENTS_KEY]) pull();
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, [pull]);

  useEffect(() => { setResult(null); }, [current ? current.id : null]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!current) return null;

  const dismiss = async () => {
    await delegationCall(FABRIC_PAYMENT_DISMISS, { id: current.id });
    pull();
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(current.bolt11);
      setResult({ ok: true, message: 'Invoice copied.' });
    } catch {
      setResult({ ok: false, message: 'Could not copy; select the invoice and copy it by hand.' });
    }
  };

  return (
    <Modal open size="small" closeOnDimmerClick={false}>
      <Modal.Header>Payment requested</Modal.Header>
      <Modal.Content>
        <p>This site asks for a Lightning payment:</p>
        <SiteName site={describeSite(current.origin)} />
        {current.detail ? <p style={{ marginTop: '0.75em' }}>{current.detail}</p> : null}
        {bolt11AmountSats(current.bolt11) != null
          ? <p>Amount: <strong>{(bolt11AmountSats(current.bolt11) as number).toLocaleString('en-US')} sats</strong></p>
          : <p>This invoice does not name an amount.</p>}
        <p style={{ fontSize: '0.85em', wordBreak: 'break-all', opacity: 0.7 }}>{current.requestUrl}</p>
        <Form>
          <TextArea readOnly rows={3} value={current.bolt11} style={{ fontFamily: 'monospace', fontSize: '0.8em' }} />
        </Form>
        <p style={{ fontSize: '0.85em', marginTop: '0.5em' }}>
          The amount is the one written in the invoice.
          {requests.length > 1 ? ` ${requests.length - 1} more waiting.` : ''}
        </p>
        {result ? <Message size="small" positive={result.ok} negative={!result.ok}>{result.message}</Message> : null}
      </Modal.Content>
      <Modal.Actions>
        <Button onClick={() => void dismiss()} content="Dismiss" />
        <Button onClick={() => void copy()} content="Copy invoice" />
        <Button as="a" href={`lightning:${current.bolt11}`} target="_blank" rel="noopener noreferrer" content="Open in Lightning wallet" />
      </Modal.Actions>
    </Modal>
  );
}
