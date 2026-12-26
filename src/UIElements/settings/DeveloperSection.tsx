'use strict';

import React from 'react';
import { Checkbox, Form } from 'semantic-ui-react';

type Props = {
  developerMode: boolean;
  onDeveloperMode: (on: boolean) => void;
};

export default function DeveloperSection (props: Props): React.ReactElement {
  const { developerMode, onDeveloperMode } = props;
  return (
    <>
      <h4 style={{ margin: '0 0 0.75em' }}>Developer</h4>
      <Form>
        <Form.Field>
          <Checkbox
            toggle
            label="Developer Mode"
            checked={developerMode}
            onChange={(_, data) => onDeveloperMode(!!data.checked)}
          />
          <p style={{ margin: '0.5em 0 0', color: 'rgba(0, 0, 0, 0.62)', fontSize: '0.85em' }}>
            Offers <code>localhost</code> as a Fabric Relay and shows background mesh registration. Turning it off
            switches the relay back to hub.fabric.pub.
          </p>
        </Form.Field>
      </Form>
    </>
  );
}
