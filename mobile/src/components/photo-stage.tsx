import { memo, useEffect, useRef } from 'react';
import { View } from 'react-native';

import { WatermarkedPhoto } from '@/components/watermarked-photo';
import type { RawPhoto } from '@/lib/photo';

/**
 * The off-screen surfaces a point's photos are stamped on: each photo at full resolution with the
 * coordinates and time across it, snapshotted by `captureRef` when the point is saved. Shared by
 * the capture screen and the edit screen, so a photo added to a point later carries the same stamp
 * as one taken with it.
 */

/** How long a save waits for a photo's stamping surface to finish drawing before going ahead anyway. */
const STAGE_WAIT_MS = 2500;

export interface StageEntry {
  node: View | null;
  loaded: boolean;
}

/**
 * The surface `captureRef` snapshots for one photo: the photo at full resolution with the stamp
 * across it. It reports into `registry` under the photo's URI, along with whether its image has
 * drawn yet — a surface snapshotted before then comes out as the stamp on a blank frame, and a
 * photo added a moment before "Save" is exactly when that would happen.
 */
export const Stage = memo(function Stage({
  photo,
  width,
  lines,
  registry,
}: {
  photo: RawPhoto;
  width: number;
  lines: string[];
  registry: Map<string, StageEntry>;
}) {
  const entry = useRef<StageEntry>({ node: null, loaded: false });
  useEffect(() => {
    const mine = entry.current;
    registry.set(photo.uri, mine);
    return () => {
      if (registry.get(photo.uri) === mine) registry.delete(photo.uri);
    };
  }, [photo.uri, registry]);

  return (
    // `collapsable={false}` stops Android optimising the container away before capture.
    <View
      ref={(node) => {
        entry.current.node = node;
      }}
      collapsable={false}>
      <WatermarkedPhoto
        uri={photo.uri}
        width={width}
        aspect={photo.height / photo.width}
        lines={lines}
        onLoad={() => {
          entry.current.loaded = true;
        }}
      />
    </View>
  );
});

/** The drawn surface for one photo, waiting briefly for its image to finish loading. */
export async function stageFor(registry: Map<string, StageEntry>, uri: string): Promise<View> {
  const deadline = Date.now() + STAGE_WAIT_MS;
  for (;;) {
    const entry = registry.get(uri);
    if (entry?.node && (entry.loaded || Date.now() >= deadline)) return entry.node;
    if (Date.now() >= deadline) throw new Error('A photo was not ready to be stamped. Try again.');
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}
