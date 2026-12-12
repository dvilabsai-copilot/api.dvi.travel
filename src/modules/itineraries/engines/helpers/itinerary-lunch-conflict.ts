import { BadRequestException } from '@nestjs/common';

export class ItineraryLunchConflict extends BadRequestException {
  constructor(message: string, savedItinerary?: { planId: number; quoteId: string }) {
    super({ code: 'ITINERARY_LUNCH_CONFLICT', message, ...(savedItinerary ? { savedItinerary } : {}) });
  }
}
