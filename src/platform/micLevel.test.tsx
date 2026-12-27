import { act, render } from '@testing-library/react-native';
import React from 'react';

/** The recorder's scratch directory, as far as the hook can see it. */
const mockRecordings = new Set<string>(['recording-from-a-killed-session.3gp']);
const mockRecorder = {
  prepareToRecordAsync: jest.fn(async () => {
    mockRecordings.add('recording-current.3gp');
  }),
  record: jest.fn(),
};

jest.mock('expo-audio', () => ({
  RecordingPresets: { LOW_QUALITY: {} },
  requestRecordingPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
  useAudioRecorder: () => mockRecorder,
  useAudioRecorderState: () => ({ canRecord: true, isRecording: true }),
}));

jest.mock('expo-file-system', () => {
  class File {
    mockName: string;
    constructor(mockName: string) {
      this.mockName = mockName;
    }
    delete() {
      mockRecordings.delete(this.mockName);
    }
  }
  class Directory {
    exists = true;
    list() {
      return [...mockRecordings].map((name) => new File(name));
    }
  }
  return { File, Directory, Paths: { cache: 'cache' } };
});

// eslint-disable-next-line import/first -- must follow the jest.mock(...) calls above
import { useMicLevel } from './micLevel';

function Probe() {
  useMicLevel();
  return null;
}

// The recorder exists only for its metering: no audio may stay on disk.
it('records with no file left in the cache, earlier sessions included', async () => {
  await render(<Probe />);
  await act(async () => {});

  expect(mockRecorder.record).toHaveBeenCalled();
  expect([...mockRecordings]).toEqual([]);
});
