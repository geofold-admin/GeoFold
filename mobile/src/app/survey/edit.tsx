import { randomUUID } from 'expo-crypto';
import { Image } from 'expo-image';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, BackHandler, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CaptureForm, type AddFieldOutcome } from '@/components/capture-form';
import { CameraGlyph, Close, ImageIcon } from '@/components/icons';
import { Stage, stageFor, type StageEntry } from '@/components/photo-stage';
import { Button, ErrorNote, Header, Loading, useT } from '@/components/ui';
import { Fonts, Radius, makeStyles, useColors } from '@/constants/theme';
import { api, errorMessage } from '@/lib/api';
import { buildDetails, formatAccuracy, formatCoords } from '@/lib/capture';
import { parseDetails } from '@/lib/details';
import { NOTE_KEY, fieldType, formErrors, missingRequired, type FormValues } from '@/lib/form';
import { DEV_BUILD_REQUIRED, getViewShot } from '@/lib/native';
import { addItem, allItems, discardPhoto, storePhoto } from '@/lib/outbox';
import { pickPhoto, stageWidth, takePhoto, type RawPhoto } from '@/lib/photo';
import { addProjectFields, mergeFields, pendingFields } from '@/lib/project-fields';
import { useSync } from '@/lib/sync-context';
import { parseSchema, type FormField, type ProjectResponse, type SurveyDetail } from '@/lib/types';

/** Photos one edit can add: the capture screen's cap, for its reason — each is stamped in memory. */
const MAX_NEW_PHOTOS = 4;

type NewPhoto = RawPhoto & { takenAt: number };

/** A saved value as the form holds it: switches as booleans, everything else as text. */
function toFormValues(fields: FormField[], details: Record<string, unknown>): FormValues {
  const out: FormValues = {};
  for (const field of fields) {
    const value = details[field.key];
    if (value === undefined || value === null) continue;
    if (fieldType(field) === 'boolean') out[field.key] = value === true || value === 'true';
    else out[field.key] = typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  return out;
}

/**
 * Edit a point that has already been saved: change its form values and note, and add photos to it.
 *
 * The edit goes through the offline outbox like a capture does, so it works with no signal and
 * survives the app being closed. It is queued as its own entry carrying the point's id in
 * `surveyId`; the sync's upsert then updates the row in place, and the photo handshake attaches
 * the new photos to the same point (see lib/outbox.ts). Position and capture time are sent back
 * unchanged.
 *
 * Added photos are stamped like captured ones, with the point's coordinates, but with the time they
 * were *added*, labelled as such: a photo picked from the gallery days later must not claim to have
 * been taken at the moment of the survey.
 *
 * Removing a photo already uploaded is not offered: the photo store has no delete yet.
 */
export default function EditSurveyScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const C = useColors();
  const T = useT();
  const { refresh, syncNow } = useSync();
  // `ref` is the point's reference ("PROYEK-007"), handed over by the detail screen.
  const { id, ref } = useLocalSearchParams<{ id: string; ref?: string }>();

  const [survey, setSurvey] = useState<SurveyDetail | null>(null);
  const [project, setProject] = useState<ProjectResponse | null>(null);
  // The point's details as saved: kept whole, so keys the form does not show survive the edit.
  const [original, setOriginal] = useState<Record<string, unknown>>({});
  const [values, setValues] = useState<FormValues>({});
  const [note, setNote] = useState('');
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [showAllErrors, setShowAllErrors] = useState(false);
  // Fields added to the form from this screen, or still waiting on this phone from an offline capture.
  const [added, setAdded] = useState<FormField[]>([]);
  const [photoUrls, setPhotoUrls] = useState<Record<string, string>>({});
  const [newPhotos, setNewPhotos] = useState<NewPhoto[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<'photo' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Edits of this point still waiting to upload, which this one builds on.
  const [queuedEdits, setQueuedEdits] = useState(0);
  const [stages] = useState(() => new Map<string, StageEntry>());
  const stagePixels = useMemo(() => stageWidth(), []);
  const canStamp = useMemo(() => getViewShot() !== null, []);

  // Loaded once, not on every focus: coming back from the camera or the form editor must not throw
  // away what has been typed.
  useEffect(() => {
    if (!id) return;
    let live = true;
    void (async () => {
      try {
        const detail = await api<SurveyDetail>(`/api/surveys/${id}`);
        const loaded = await api<ProjectResponse>(`/api/projects/${detail.projectId}`).catch(() => null);
        // An earlier edit of this point may still be waiting on the phone. Start from its values,
        // not the server's: every edit sends the whole form, so one built on the server's copy
        // would put back, on sync, whatever the earlier edit had changed.
        const queued = (await allItems())
          .filter((i) => i.surveyId === detail.id)
          .sort((a, b) => a.createdAt - b.createdAt);
        if (!live) return;
        const latest = queued[queued.length - 1];
        const details = parseDetails(latest ? latest.detailsJson : detail.detailsJson);
        setQueuedEdits(queued.length);
        const extra = pendingFields(detail.projectId);
        setSurvey(detail);
        setProject(loaded);
        setOriginal(details);
        setAdded(extra);
        setValues(toFormValues(mergeFields(parseSchema(loaded?.formSchema), extra), details));
        setNote(typeof details[NOTE_KEY] === 'string' ? (details[NOTE_KEY] as string) : '');

        // Thumbnails of what the point carries already. Signed and short-lived, so never cached.
        const entries = await Promise.all(
          detail.photos.map(async (photo) => {
            try {
              const { url } = await api<{ url: string | null }>(`/api/surveys/${detail.id}/photos/${photo.id}/url`, {
                cache: 'none',
              });
              return url ? ([photo.id, url] as const) : null;
            } catch {
              return null;
            }
          }),
        );
        if (live) setPhotoUrls(Object.fromEntries(entries.filter((e): e is readonly [string, string] => !!e)));
      } catch (e) {
        if (live) setLoadError(errorMessage(e, 'Could not load this point.'));
      }
    })();
    return () => {
      live = false;
    };
  }, [id]);

  const fields = useMemo(() => mergeFields(parseSchema(project?.formSchema), added), [project, added]);
  const errors = useMemo(() => formErrors(fields, values), [fields, values]);
  const missing = useMemo(() => missingRequired(fields, values), [fields, values]);

  const setValue = useCallback((key: string, value: string | boolean) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setDirty(true);
  }, []);
  const touch = useCallback((key: string) => {
    setTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  }, []);
  const changeNote = useCallback((v: string) => {
    setNote(v);
    setDirty(true);
  }, []);

  const projectId = survey?.projectId;
  const addFields = useCallback(
    async (next: FormField[]): Promise<AddFieldOutcome> => {
      if (!projectId) return 'queued';
      setAdded((prev) => mergeFields(prev, next));
      const updated = await addProjectFields(projectId, next);
      if (!updated) return 'queued';
      setProject(updated);
      return 'saved';
    },
    [projectId],
  );

  // The stamp on each new photo: where the point is, and when the photo was added to it.
  const stampLines = useMemo(() => {
    const lines = new Map<string, string[]>();
    if (!survey) return lines;
    const position = `${formatCoords(survey.latitude, survey.longitude)} ${formatAccuracy(survey.accuracyMeters)}`.trim();
    for (const photo of newPhotos) {
      lines.set(photo.uri, [position, `Added ${new Date(photo.takenAt).toLocaleString()}`, project?.name ?? ''].filter(Boolean));
    }
    return lines;
  }, [survey, project, newPhotos]);

  const addPhoto = async (source: 'camera' | 'library') => {
    if (busy || newPhotos.length >= MAX_NEW_PHOTOS) return;
    setBusy('photo');
    setError(null);
    try {
      const photo = source === 'camera' ? await takePhoto() : await pickPhoto();
      if (photo) {
        setNewPhotos((prev) => [...prev, { ...photo, takenAt: Date.now() }]);
        setDirty(true);
      }
    } catch (e) {
      setError(errorMessage(e, 'Could not add the photo.'));
    } finally {
      setBusy(null);
    }
  };

  const removeNew = (uri: string) => setNewPhotos((prev) => prev.filter((p) => p.uri !== uri));

  const leave = useCallback(() => {
    if (!dirty || busy === 'save') {
      router.back();
      return;
    }
    Alert.alert('Discard changes?', 'The new photos and edits to this point have not been saved.', [
      { text: 'Keep editing', style: 'cancel' },
      { text: 'Discard', style: 'destructive', onPress: () => router.back() },
    ]);
  }, [busy, dirty, router]);

  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        if (!dirty) return false;
        leave();
        return true;
      });
      return () => subscription.remove();
    }, [dirty, leave]),
  );

  const save = async () => {
    if (!survey || busy) return;
    if (Object.keys(errors).length > 0) {
      setShowAllErrors(true);
      setError(
        missing.length
          ? `Fill in the required field${missing.length === 1 ? '' : 's'}: ${missing.map((f) => f.label ?? f.key).join(', ')}.`
          : 'Some fields have values in the wrong format — see the notes under them.',
      );
      return;
    }
    const viewShot = getViewShot();
    if (newPhotos.length && !viewShot) {
      // An unstamped photo would quietly strip the evidence the coordinates provide.
      setError(`Photos cannot be added without stamping them. ${DEV_BUILD_REQUIRED}`);
      return;
    }
    if (!dirty) {
      router.back();
      return;
    }

    setBusy('save');
    setError(null);
    const stored: { id: string; uri: string; capturedAtUtc: string }[] = [];
    let queued = false;
    try {
      if (viewShot) {
        for (const photo of newPhotos) {
          const stage = await stageFor(stages, photo.uri);
          const photoId = randomUUID();
          const stampedUri = await viewShot.captureRef(stage, { format: 'jpg', quality: 0.85, result: 'tmpfile' });
          stored.push({ id: photoId, uri: await storePhoto(stampedUri, photoId), capturedAtUtc: new Date(photo.takenAt).toISOString() });
        }
      }

      // The form's fields are replaced (a cleared one is removed) and the note rewritten. Anything
      // else the point carries — a field since taken off the form, drone metadata — stays as it was.
      const details: Record<string, unknown> = { ...original };
      for (const field of fields) delete details[field.key];
      Object.assign(details, buildDetails(fields, values));
      delete details[NOTE_KEY];
      if (note.trim()) details[NOTE_KEY] = note.trim();

      await addItem({
        id: randomUUID(),
        surveyId: survey.id,
        projectId: survey.projectId,
        projectName: project?.name ?? '',
        latitude: survey.latitude,
        longitude: survey.longitude,
        accuracyMeters: survey.accuracyMeters,
        capturedAtUtc: survey.capturedAtUtc,
        detailsJson: JSON.stringify(details),
        photoId: stored[0]?.id ?? randomUUID(),
        photoUri: stored[0]?.uri ?? null,
        ...(stored.length > 1 ? { extraPhotos: stored.slice(1) } : null),
        status: 'pending',
        createdAt: Date.now(),
      });
      queued = true;

      await refresh();
      void syncNow();
      router.back();
    } catch (e) {
      // Stamped copies that never reached the queue belong to nothing; a second try makes its own.
      if (!queued) for (const photo of stored) discardPhoto(photo.uri);
      setError(errorMessage(e, 'Could not save the changes.'));
    } finally {
      setBusy(null);
    }
  };

  if (loadError) {
    return (
      <View style={{ flex: 1, backgroundColor: C.surface, paddingTop: insets.top }}>
        <Header title="Edit point" onBack={() => router.back()} />
        <View style={{ padding: 20 }}>
          <ErrorNote message={loadError} />
        </View>
      </View>
    );
  }

  if (!survey) {
    return (
      <View style={{ flex: 1, backgroundColor: C.surface, paddingTop: insets.top }}>
        <Header title="Edit point" onBack={() => router.back()} />
        <Loading />
      </View>
    );
  }

  const existing = [...survey.photos].sort((a, b) => a.capturedAtUtc.localeCompare(b.capturedAtUtc));
  const full = newPhotos.length >= MAX_NEW_PHOTOS;
  const photoDisabled = !!busy || full;

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: C.surface, paddingTop: insets.top }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Header title="Edit point" onBack={leave} />

      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
        <Text style={styles.reference} numberOfLines={1}>
          {ref || project?.name || 'Point'}
        </Text>
        <Text style={[T.mono, { marginTop: 4 }]}>{formatCoords(survey.latitude, survey.longitude)}</Text>
        {queuedEdits ? (
          <Text style={[T.caption, { marginTop: 8 }]}>
            {`Includes ${queuedEdits === 1 ? 'an earlier edit' : `${queuedEdits} earlier edits`} still waiting to upload.`}
          </Text>
        ) : null}

        <Text style={[T.section, { marginTop: 22, marginBottom: 10 }]}>
          {`Photos · ${existing.length + newPhotos.length}`}
        </Text>
        {existing.length + newPhotos.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {existing.map((photo) =>
              photoUrls[photo.id] ? (
                <Image
                  key={photo.id}
                  source={{ uri: photoUrls[photo.id], cacheKey: photo.id }}
                  style={styles.thumb}
                  contentFit="cover"
                />
              ) : (
                <View key={photo.id} style={[styles.thumb, { backgroundColor: C.bg95 }]} />
              ),
            )}
            {newPhotos.map((photo) => (
              <View key={photo.uri}>
                <Image source={{ uri: photo.uri }} style={[styles.thumb, styles.thumbNew]} contentFit="cover" />
                <View style={styles.newBadge} pointerEvents="none">
                  <Text style={styles.newBadgeText}>NEW</Text>
                </View>
                <Pressable
                  onPress={() => removeNew(photo.uri)}
                  disabled={busy === 'save'}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Remove this new photo"
                  style={styles.thumbRemove}>
                  <Close size={10} />
                </Pressable>
              </View>
            ))}
          </ScrollView>
        ) : (
          <Text style={T.sub}>No photos on this point yet.</Text>
        )}

        <View style={styles.photoActions}>
          <Pressable
            onPress={() => void addPhoto('camera')}
            disabled={photoDisabled}
            accessibilityRole="button"
            accessibilityLabel="Take a photo and add it to this point"
            style={({ pressed }) => [styles.photoButton, { opacity: photoDisabled ? 0.45 : pressed ? 0.7 : 1 }]}>
            <CameraGlyph size={18} color={C.accentText} />
            <Text style={styles.photoButtonText}>{busy === 'photo' ? 'Opening…' : 'Take photo'}</Text>
          </Pressable>
          <Pressable
            onPress={() => void addPhoto('library')}
            disabled={photoDisabled}
            accessibilityRole="button"
            accessibilityLabel="Pick a photo from the gallery and add it to this point"
            style={({ pressed }) => [styles.photoButton, { opacity: photoDisabled ? 0.45 : pressed ? 0.7 : 1 }]}>
            <ImageIcon size={18} color={C.accentText} />
            <Text style={styles.photoButtonText}>From gallery</Text>
          </Pressable>
        </View>
        <Text style={[T.caption, { marginTop: 8 }]}>
          {full
            ? `Up to ${MAX_NEW_PHOTOS} new photos at a time. Save, then add more.`
            : "New photos are stamped with this point's coordinates and the time they were added."}
        </Text>
        {!canStamp && newPhotos.length ? <ErrorNote message={`Photos cannot be stamped in this build. ${DEV_BUILD_REQUIRED}`} /> : null}

        <Text style={[T.section, { marginTop: 24, marginBottom: 10 }]}>Details</Text>
        <CaptureForm
          fields={fields}
          values={values}
          onChange={setValue}
          note={note}
          onNoteChange={changeNote}
          showAllErrors={showAllErrors}
          touched={touched}
          onTouch={touch}
          onAddFields={addFields}
          onEditForm={() => router.push(`/project/new?id=${survey.projectId}`)}
        />
      </ScrollView>

      <View style={[styles.actions, { paddingBottom: insets.bottom + 16 }]}>
        <ErrorNote message={error} />
        <View style={styles.actionRow}>
          <Button title="Cancel" variant="outline" onPress={leave} disabled={busy === 'save'} style={{ flex: 1 }} />
          <Button
            title={busy === 'save' ? 'Saving…' : 'Save changes'}
            onPress={() => void save()}
            busy={busy === 'save'}
            disabled={!!busy}
            style={{ flex: 1.4 }}
          />
        </View>
      </View>

      {/*
        The surfaces `captureRef` snapshots, one per new photo. Parked off-screen rather than hidden
        with opacity, because a zero-opacity view snapshots as blank on some Android devices.
      */}
      <View style={styles.stage} pointerEvents="none">
        {newPhotos.map((photo) => (
          <Stage key={photo.uri} photo={photo} width={stagePixels} lines={stampLines.get(photo.uri) ?? []} registry={stages} />
        ))}
      </View>
    </KeyboardAvoidingView>
  );
}

const useStyles = makeStyles((C) => ({
  reference: { fontSize: 17, fontWeight: '600', color: C.ink, fontFamily: Fonts.mono, letterSpacing: 0.3 },
  thumb: { width: 84, height: 84, borderRadius: Radius.md },
  thumbNew: { borderWidth: 2, borderColor: C.accent },
  newBadge: {
    position: 'absolute',
    left: 6,
    bottom: 6,
    backgroundColor: C.accent,
    borderRadius: Radius.pill,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  newBadgeText: { fontSize: 9, fontWeight: '700', color: '#fff', fontFamily: Fonts.sans, letterSpacing: 0.4 },
  thumbRemove: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  photoActions: { flexDirection: 'row', gap: 10, marginTop: 14 },
  photoButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: C.line85,
    borderRadius: Radius.lg,
    backgroundColor: C.surface,
  },
  photoButtonText: { fontSize: 14, fontWeight: '600', color: C.accentText, fontFamily: Fonts.sans },
  actions: {
    paddingHorizontal: 20,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: C.line90,
    backgroundColor: C.surface,
    gap: 10,
  },
  actionRow: { flexDirection: 'row', gap: 10 },
  stage: { position: 'absolute', left: -10000, top: 0 },
}));
