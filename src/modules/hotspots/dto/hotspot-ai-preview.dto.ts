import { IsOptional, IsString, Length, Matches } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

function trimText({ obj, key }: { obj: Record<string, unknown>; key: string }) {
  const value = obj[key];
  return typeof value === 'string' ? value.trim() : value;
}

export class HotspotAiPreviewDto {
  @ApiProperty({ example: 'Mysore Palace' })
  @Transform(trimText)
  @IsString()
  @Length(2, 200)
  @Matches(/[\p{L}\p{N}]/u)
  name!: string;

  @ApiPropertyOptional({ example: 'Mysore' })
  @Transform(trimText)
  @IsOptional()
  @IsString()
  @Length(2, 160)
  @Matches(/[\p{L}\p{N}]/u)
  cityHint?: string;

  @ApiPropertyOptional({ description: 'Candidate ID returned by a previous preview for the same name and city' })
  @Transform(trimText)
  @IsOptional()
  @IsString()
  @Matches(/^[a-f0-9]{24}$/)
  candidateId?: string;
}

export const hotspotWeekdays = [
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
] as const;
export type HotspotWeekday = typeof hotspotWeekdays[number];
export type HotspotAiDay = {
  is24Hours: boolean;
  closed24Hours: boolean;
  timeSlots: { start: string; end: string }[];
};
export type HotspotAiSuggestions = Partial<{
  name: string;
  type: string;
  description: string;
  disclaimer: string;
  address: string;
  landmark: string;
  locations: string[];
  latitude: string;
  longitude: string;
  duration: string;
  rating: number;
  openingHours: Partial<Record<HotspotWeekday, HotspotAiDay>>;
}>;
export type HotspotAiSource = { title: string; url: string; retrievedAt: string };
export type HotspotAiVideo = { url: string; title: string; source: HotspotAiSource };
export type HotspotAiField = Exclude<keyof HotspotAiSuggestions, 'openingHours'> | `openingHours.${HotspotWeekday}`;
export type HotspotAiEvidence = {
  field: HotspotAiField;
  status: 'verified' | 'suggested' | 'unknown' | 'conflicting';
  sources: HotspotAiSource[];
};
export type HotspotAiCandidate = {
  id: string;
  name: string;
  city: string;
  address?: string;
  source: HotspotAiSource;
};
export type HotspotAiUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  webSearchCalls: number;
};
export type HotspotAiPreview = {
  status: 'matched' | 'ambiguous' | 'duplicate' | 'partial' | 'not_found';
  venue?: HotspotAiCandidate;
  candidates: HotspotAiCandidate[];
  duplicates: { id: number; name: string }[];
  suggestions: HotspotAiSuggestions;
  fieldEvidence: HotspotAiEvidence[];
  warnings: string[];
  accessNote?: { text: string; source: HotspotAiSource };
  usage: HotspotAiUsage | null;
  cached: boolean;
  requestId: string;
};
