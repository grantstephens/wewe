import React from 'react';
import { Linking, ScrollView, StyleSheet, View } from 'react-native';
import { Button, HelperText, Switch, Text, TextInput, useTheme } from 'react-native-paper';

import { DEFAULT_SIGNALING_SERVER_URL, SETTINGS_KEYS } from '../domain/store';
import { playBeep } from '../platform/sounds';
import { useWewe } from '../WeweContext';

/**
 * The signaling relay URL defaults to DEFAULT_SIGNALING_SERVER_URL (a
 * convenience instance the project maintainer runs) so the app works out
 * of the box, but nothing requires using it — this field always shows the
 * effective value and Save persists whatever's typed here, overriding the
 * default. Both Monitor and Parent screens read this same persisted value.
 */
export function SettingsScreen() {
  const theme = useTheme();
  const { store, bump } = useWewe();
  const [relayUrl, setRelayUrl] = React.useState('');
  const [cryBeepEnabled, setCryBeepEnabled] = React.useState(true);
  const [disconnectBeepEnabled, setDisconnectBeepEnabled] = React.useState(true);
  const [saved, setSaved] = React.useState(false);

  React.useEffect(() => {
    store.getSetting(SETTINGS_KEYS.signalingServerUrl).then((value) => setRelayUrl(value || DEFAULT_SIGNALING_SERVER_URL));
    store.getSetting(SETTINGS_KEYS.cryBeepEnabled).then((value) => setCryBeepEnabled(value !== 'false'));
    store.getSetting(SETTINGS_KEYS.disconnectBeepEnabled).then((value) => setDisconnectBeepEnabled(value !== 'false'));
  }, [store]);

  const save = async () => {
    await store.setSetting(SETTINGS_KEYS.signalingServerUrl, relayUrl.trim());
    await store.setSetting(SETTINGS_KEYS.cryBeepEnabled, cryBeepEnabled ? 'true' : 'false');
    await store.setSetting(SETTINGS_KEYS.disconnectBeepEnabled, disconnectBeepEnabled ? 'true' : 'false');
    // Running sessions reconnect if the relay changed.
    bump();
    setSaved(true);
  };

  return (
    <ScrollView contentContainerStyle={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Text variant="titleLarge" style={styles.title}>
        Settings
      </Text>

      <Text variant="titleMedium" style={styles.sectionTitle}>
        Alerts
      </Text>
      <View style={styles.toggleRow}>
        <Text variant="bodyMedium" style={styles.toggleLabel}>
          Beep when a cry is detected
        </Text>
        <Switch
          testID="cry-beep-switch"
          value={cryBeepEnabled}
          onValueChange={(value) => {
            setCryBeepEnabled(value);
            setSaved(false);
          }}
        />
      </View>
      <View style={styles.toggleRow}>
        <Text variant="bodyMedium" style={styles.toggleLabel}>
          Beep when the monitor is unreachable
        </Text>
        <Switch
          testID="disconnect-beep-switch"
          value={disconnectBeepEnabled}
          onValueChange={(value) => {
            setDisconnectBeepEnabled(value);
            setSaved(false);
          }}
        />
      </View>
      <Button mode="outlined" onPress={() => playBeep().catch(() => {})} style={styles.testButton}>
        Test alert sound
      </Button>

      <Text variant="titleMedium" style={styles.sectionTitle}>
        Signaling server
      </Text>
      <Text variant="bodyMedium" style={styles.help}>
        wewe has no server of its own beyond this: a small relay that only ever forwards call
        setup, never audio. A default is provided so this works out of the box — run your own
        instead, or point at one you trust.{' '}
        <Text style={{ color: theme.colors.primary }} onPress={() => Linking.openURL('https://wewe.hub13.xyz/privacy/')}>
          Read more about what it can see.
        </Text>
      </Text>
      <TextInput
        label="Relay URL"
        placeholder="wss://relay.example.com"
        autoCapitalize="none"
        autoCorrect={false}
        value={relayUrl}
        onChangeText={(text) => {
          setRelayUrl(text);
          setSaved(false);
        }}
      />
      <HelperText type="info" visible={saved}>
        Saved.
      </HelperText>
      <View style={styles.actions}>
        <Button mode="contained" onPress={save}>
          Save
        </Button>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, padding: 24 },
  title: { marginBottom: 16 },
  sectionTitle: { marginTop: 8, marginBottom: 4 },
  help: { marginBottom: 12 },
  actions: { marginTop: 12 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  toggleLabel: { flex: 1, marginRight: 12 },
  testButton: { marginBottom: 16, alignSelf: 'flex-start' },
});
