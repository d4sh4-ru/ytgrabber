import { inject, Injectable } from '@angular/core';
import { Transport } from '../api/transport';

export interface MediaCompatibility {
    compatible: boolean;
    canConvert: boolean;
    format: string;
    videoCodec: string;
    pixelFormat: string;
    audioCodec: string;
    durationSeconds: number;
    sizeBytes: number;
    reason: string;
    revision: string;
}

export interface CompatibilityJob {
    videoId: string;
    state: 'idle' | 'running' | 'done' | 'error' | 'canceled';
    changed: boolean;
    error?: string;
    warning?: string;
}

@Injectable({ providedIn: 'root' })
export class CompatibilityService {
    private readonly transport = inject(Transport);

    public inspect(id: string): Promise<MediaCompatibility> {
        return this.transport.call('InspectCompatibility', [id]);
    }

    public start(id: string, revision: string): Promise<CompatibilityJob> {
        return this.transport.call('StartCompatibility', [id, revision]);
    }

    public status(id: string): Promise<CompatibilityJob> {
        return this.transport.call('GetCompatibilityJob', [id]);
    }

    public cancel(id: string): Promise<CompatibilityJob> {
        return this.transport.call('CancelCompatibilityJob', [id]);
    }
}
