import {
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';

@Injectable()
export class TollSyncService {
  private readonly dataUrl =
    'https://raw.githubusercontent.com/ForceGT/india-toll-plazas/main/data/latest.json';

  private cache: Record<string, unknown>[] = [];
  private cachedAt = 0;
  private readonly cacheDuration = 60 * 60 * 1000;

  async getPlazas() {
    if (
      this.cache.length &&
      Date.now() - this.cachedAt < this.cacheDuration
    ) {
      return this.cache;
    }

    try {
      const response = await fetch(this.dataUrl, {
        signal: AbortSignal.timeout(20000),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data: unknown = await response.json();

      if (!Array.isArray(data)) {
        throw new Error('Invalid toll dataset');
      }

      this.cache = data.filter(
        (row) =>
          row !== null &&
          typeof row === 'object' &&
          !Array.isArray(row),
      );

      this.cachedAt = Date.now();

      return this.cache;
    } catch {
      throw new ServiceUnavailableException(
        'External toll data is unavailable. Existing DVI charges are unchanged.',
      );
    }
  }

  private normalize(value: unknown): string {
    return String(value ?? '')
      .replace(/\s+/g, '')
      .toLowerCase();
  }

  private parseRate(value: unknown): number | null {
    if (
      value === null ||
      value === undefined ||
      String(value).trim() === ''
    ) {
      return null;
    }

    if (
      typeof value !== 'number' &&
      typeof value !== 'string'
    ) {
      return null;
    }

    const amount = Number(value);

    return Number.isFinite(amount) && amount >= 0
      ? amount
      : null;
  }

  async preview(state?: string) {
    const plazas = await this.getPlazas();

    const selectedState = this.normalize(state);
    const now = Date.now();

    const rows = plazas

      // Support the actual API activity field.
      .filter((row) => {
        const active = this.normalize(
          row.active ?? row.is_active,
        );

        return ![
          'false',
          '0',
          'inactive',
          'closed',
        ].includes(active);
      })

      // Support different state name formats.
      .filter(
        (row) =>
          !selectedState ||
          this.normalize(row.state_name) === selectedState,
      )

      .map((row) => {
        const revision = Date.parse(
          String(row.rate_revision_date ?? ''),
        );

        const effective = Date.parse(
          String(row.rate_effective_date ?? ''),
        );

        const dateValid =
          Number.isFinite(revision) &&
          Number.isFinite(effective) &&
          effective <= now &&
          revision > now;

        const activeConfirmed = [
          'true',
          '1',
          'active',
        ].includes(
          this.normalize(row.active ?? row.is_active),
        );

        const car = this.parseRate(row.car_single);
        const lcv = this.parseRate(row.lcv_single);
        const bus = this.parseRate(row.bus_single);

        const missingRates =
          car === null ||
          lcv === null ||
          bus === null;

        // Correct toll plaza name mapping.
        const name =
          String(row.tollplaza_name ?? '').trim() ||
          String(row.plaza_name ?? '').trim() ||
          String(row.toll_plaza_name ?? '').trim() ||
          String(row.name ?? '').trim() ||
          'Unnamed toll plaza';

        const requiresVerification =
          !dateValid ||
          !activeConfirmed ||
          missingRates;

        return {
          // Correct toll plaza ID mapping.
          id: row.tollplaza_id ?? row.id ?? null,

          name,

          code: row.tollplaza_code ?? null,
          state: row.state_name ?? null,
          highway: row.nh_no ?? null,
          latitude: row.latitude ?? null,
          longitude: row.longitude ?? null,
          chainage: row.chainage ?? null,

          // Single journey charges.
          car,
          lcv,
          bus,

          // Return journey charges.
          carReturn: this.parseRate(row.car_return),
          lcvReturn: this.parseRate(row.lcv_return),
          busReturn: this.parseRate(row.bus_return),

          // Additional vehicle categories.
          multiAxle: this.parseRate(
            row.multiaxle_single,
          ),

          axle4To6: this.parseRate(
            row.axle_4_6_single,
          ),

          axle7Plus: this.parseRate(
            row.axle_7_plus_single,
          ),

          hcm: this.parseRate(row.hcm_single),

          // Tariff validity information.
          effectiveDate:
            row.rate_effective_date ?? null,

          revisionDate:
            row.rate_revision_date ?? null,

          lastUpdated:
            row.last_updated ?? null,

          dataSource:
            row.data_source ?? null,

          confidence:
            row.data_confidence ?? null,

          activeConfirmed,
          dateValid,
          missingRates,
          requiresVerification,

          tariffStatus: requiresVerification
            ? 'Requires verification'
            : 'Within reported validity period',

          // External reference only.
          officiallyVerified: false,
        };
      });

    return {
      source: 'ForceGT India Toll Plazas',
      readOnly: true,
      total: rows.length,
      rows,
    };
  }
}