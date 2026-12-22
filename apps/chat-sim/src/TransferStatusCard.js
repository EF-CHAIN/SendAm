import { Linking, Pressable, Text, View } from 'react-native';
import { transferPhase, transferStatusLabel } from './transferStatus';

const PHASE_COLORS = {
  settled: { light: '#047857', dark: '#34d399' },
  failed: { light: '#b91c1c', dark: '#f87171' },
  pending: { light: '#92400e', dark: '#fbbf24' },
};

/** A small card under the conversation showing the latest real transfer (#1278). */
export default function TransferStatusCard({ transfer, darkMode = false }) {
  if (!transfer) return null;
  const phase = transferPhase(transfer.status);
  const color = PHASE_COLORS[phase][darkMode ? 'dark' : 'light'];
  return (
    <View
      testID="transfer-status-card"
      accessibilityRole="summary"
      accessibilityLabel={`Transfer ${transferStatusLabel(transfer.status)}`}
      className="mx-3 my-2 px-3 py-2 rounded-xl border"
      style={{
        backgroundColor: darkMode ? '#1f2c33' : '#ffffff',
        borderColor: darkMode ? '#2a3942' : '#e5e7eb',
      }}
    >
      <View className="flex-row justify-between items-center">
        <Text style={{ color: darkMode ? '#e9edef' : '#111827' }} className="text-sm font-semibold">
          {`${transfer.amount} ${transfer.asset}`}
        </Text>
        <Text testID="transfer-status-label" style={{ color }} className="text-sm font-semibold">
          {transferStatusLabel(transfer.status)}
        </Text>
      </View>
      {transfer.receiptId ? (
        <Text style={{ color: darkMode ? '#8696a0' : '#6b7280' }} className="text-xs mt-1">
          {`Receipt ${transfer.receiptId}`}
        </Text>
      ) : null}
      {transfer.explorerUrl ? (
        <Pressable
          testID="transfer-explorer-link"
          accessibilityRole="link"
          accessibilityLabel="View on Stellar explorer"
          onPress={() => Linking.openURL(transfer.explorerUrl)}
        >
          <Text style={{ color: darkMode ? '#53bdeb' : '#2563eb' }} className="text-xs mt-1 underline">
            View on Stellar explorer
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
