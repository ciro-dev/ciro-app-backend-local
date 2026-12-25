import { Inject, Injectable, Optional, forwardRef } from '@nestjs/common';
import { UsersService } from '../users/users.service';
import { MapRepository } from './map.repository';
import { ChatGateway } from '../chat/chat.gateway';
import {
  FULLY_VISIBLE,
  ProfileVisibility,
  UserSettingsReader,
} from '../users/settings/user-settings.reader';
import { PrivacyAudience } from '../users/schemas/user.schema';

export interface MapUserDto {
  _id: string;
  name: string;
  ciroId?: string;
  /** Only for the viewer's location peers, never for strangers on Explore. */
  phoneNumber?: string;
  avatarUrl?: string;
  isOnline: boolean;
  location: { type: 'Point'; coordinates: [number, number] };
  locationUpdatedAt: string;
  sharedGroupIds: string[];
  isCoarse?: boolean;
  hasActiveStatus?: boolean;
}

/** The user fields the map reads, from the users repository's map queries. */
interface MapUserSource {
  _id: { toString(): string };
  name: string;
  ciroId?: string;
  phoneNumber: string;
  avatarUrl?: string;
  isOnline?: boolean;
  isGhostMode?: boolean;
  isSharingLocation?: boolean;
  location?: { coordinates?: number[] };
  locationUpdatedAt?: Date | string | number;
  hasActiveStatus?: boolean;
}

/**
 * `locationUpdatedAt` as an ISO string: a Date-like value is used as is,
 * anything else goes through `new Date()`. Note: when the value is missing
 * this throws, as the inline expression it replaces did.
 */
function isoString(value: Date | string | number | undefined): string {
  const probe = (value ?? new Date(0)) as { toISOString?: unknown };
  return probe.toISOString
    ? (value as Date).toISOString()
    : new Date(value ?? 0).toISOString();
}

/** Truncates to ~2 decimal places (~1.1km grid) — FR-001b, R9. */
export function coarsen(value: number): number {
  return Math.trunc(value * 100) / 100;
}

@Injectable()
export class MapService {
  constructor(
    private readonly usersService: UsersService,
    private readonly mapRepository: MapRepository,
    @Inject(forwardRef(() => ChatGateway))
    private readonly chatGateway: ChatGateway,
    // Privacy settings (profile photo, last seen, status). Optional for
    // older test setups: without it everything is shown.
    @Optional() private readonly settingsReader?: UserSettingsReader,
  ) {}

  /** What [viewerId] may see of each user's profile (privacy settings). */
  private async visibilityFor(
    viewerId: string,
    users: MapUserSource[],
  ): Promise<Map<string, ProfileVisibility>> {
    if (!this.settingsReader || users.length === 0) return new Map();
    return this.settingsReader.visibilityFor(
      viewerId,
      users.map((u) => u._id.toString()),
    );
  }

  async updateLocation(userId: string, lng: number, lat: number) {
    return this.usersService.updateLocation(userId, lng, lat);
  }

  /** All location peers (non-distance-limited) for the "All Locations" filter (FR-018). */
  async getVisibleUsers(viewerId: string): Promise<MapUserDto[]> {
    const peerIds = await this.usersService.findLocationPeerIds(viewerId);
    if (!peerIds.length) return [];

    const [users, sharedGroupIdsByMember, statusAuthorIds] = await Promise.all([
      this.usersService.findManyByIds(peerIds),
      this.mapRepository.getSharedGroupIdsByMember(viewerId),
      this.mapRepository.getActiveShowOnMapAuthorIds(),
    ]);
    const statusAuthorSet = new Set(statusAuthorIds);

    const shown = users.filter(
      (u: MapUserSource) =>
        u.isGhostMode !== true &&
        u.isSharingLocation === true &&
        u.location?.coordinates,
    );
    const visibility = await this.visibilityFor(viewerId, shown);
    return shown.map((u: MapUserSource) =>
      this.toMapUserDto(
        u,
        sharedGroupIdsByMember,
        false,
        statusAuthorSet.has(u._id.toString()),
        visibility.get(u._id.toString()),
      ),
    );
  }

  async getNearbyUsers(
    userId: string,
    lng: number,
    lat: number,
    maxDistanceKm: number,
  ): Promise<MapUserDto[]> {
    const peerIds = await this.usersService.findLocationPeerIds(userId);
    const sharedGroupIdsByMember =
      await this.mapRepository.getSharedGroupIdsByMember(userId);
    const users = await this.usersService.getNearbyUsers(
      userId,
      lng,
      lat,
      maxDistanceKm,
      peerIds,
    );
    const visibility = await this.visibilityFor(userId, users);
    return users.map((u: MapUserSource) =>
      this.toMapUserDto(
        u,
        sharedGroupIdsByMember,
        false,
        u.hasActiveStatus === true,
        visibility.get(u._id.toString()),
      ),
    );
  }

  /**
   * Explore tab (FR-001a/b): users with an active SHOW_ON_MAP status, without
   * the ones in Ghost Mode or in a block with the viewer. A stranger gets
   * coarse coordinates and no phone number: the exact ones are only for
   * location peers.
   */
  async getExploreUsers(viewerId: string): Promise<MapUserDto[]> {
    const [authorIds, peerIds, blocked] = await Promise.all([
      this.mapRepository.getActiveShowOnMapAuthorIds(),
      this.usersService.findLocationPeerIds(viewerId),
      this.usersService.findBlockedEitherWay(viewerId),
    ]);
    const candidateIds = authorIds.filter(
      (id) => id !== viewerId && !blocked.has(id),
    );
    if (!candidateIds.length) return [];

    const users = await this.usersService.findManyByIds(candidateIds);
    const sharedGroupIdsByMember =
      await this.mapRepository.getSharedGroupIdsByMember(viewerId);

    const peers = new Set(peerIds);

    const located = users.filter(
      (u: MapUserSource) => u.isGhostMode !== true && u.location?.coordinates,
    );
    const [visibility, statusAudience] = await Promise.all([
      this.visibilityFor(viewerId, located),
      this.settingsReader && located.length
        ? this.settingsReader.audiencesOf(
            located.map((u: MapUserSource) => u._id.toString()),
            'status',
          )
        : Promise.resolve(new Map<string, PrivacyAudience>()),
    ]);
    return (
      located
        // A "Show on Map" status is the author's explicit choice to appear
        // to everyone on Explore, so only a "status: nobody" setting removes
        // them; "contacts" does not (it would empty Explore by default).
        .filter(
          (u: MapUserSource) =>
            statusAudience.get(u._id.toString()) !== PrivacyAudience.NOBODY,
        )
        .map((u: MapUserSource) => {
          const id = u._id.toString();
          // Every candidate here came from getActiveShowOnMapAuthorIds(), so
          // by construction all of them currently have an active status.
          return this.toMapUserDto(
            u,
            sharedGroupIdsByMember,
            !peers.has(id),
            true,
            {
              ...(visibility.get(id) ?? FULLY_VISIBLE),
              status: true,
            },
          );
        })
    );
  }

  async getGroups(userId: string) {
    const rooms = await this.mapRepository.getGroupRoomsForUser(userId);
    return rooms.map((room) => ({
      id: room._id.toString(),
      name: room.name ?? 'Group',
      memberCount: room.participants?.length ?? 0,
      avatarUrl: room.avatarUrl ?? null,
      initials: (room.name ?? 'G')
        .split(' ')
        .map((w: string) => w[0])
        .filter(Boolean)
        .slice(0, 2)
        .join('')
        .toUpperCase(),
    }));
  }

  /** FR-012: toggling Ghost Mode reaches the user's location peers in near-real-time. */
  async setGhostMode(userId: string, enabled: boolean) {
    await this.usersService.setGhostMode(userId, enabled);

    const peerIds = await this.usersService.findLocationPeerIds(userId);
    if (enabled) {
      // Same race as Stop Sharing: drop any update enqueued moments ago but
      // not yet flushed, so it can't resurrect the marker right after this.
      this.chatGateway.cancelPendingLocationUpdates(userId);
      for (const peerId of peerIds) {
        this.chatGateway.emitToUser(peerId, 'locationHidden', { userId });
      }
    } else {
      const user = await this.usersService.findById(userId);
      if (user?.location?.coordinates && user.locationUpdatedAt) {
        const [longitude, latitude] = user.location.coordinates;
        // Peers are contacts, so only a "last seen: nobody" setting hides it.
        const showsLastSeen = this.settingsReader
          ? (await this.settingsReader.audienceOf(userId, 'lastSeen')) !==
            PrivacyAudience.NOBODY
          : true;
        for (const peerId of peerIds) {
          this.chatGateway.emitToUser(peerId, 'locationUpdate', {
            updates: [
              {
                userId,
                longitude,
                latitude,
                isOnline: showsLastSeen && user.isOnline === true,
                lastUpdatedAt: user.locationUpdatedAt.toISOString(),
              },
            ],
          });
        }
      }
    }

    return { isGhostMode: enabled };
  }

  async getGhostMode(userId: string) {
    return { isGhostMode: await this.usersService.isGhostMode(userId) };
  }

  private toMapUserDto(
    user: MapUserSource,
    sharedGroupIdsByMember: Map<string, string[]>,
    isStranger: boolean,
    hasActiveStatus = false,
    visibility: ProfileVisibility = FULLY_VISIBLE,
  ): MapUserDto {
    const id = user._id.toString();
    // Callers pass only users with coordinates.
    const [lng, lat] = user.location!.coordinates!;
    hasActiveStatus = hasActiveStatus && visibility.status;
    return {
      _id: id,
      name: user.name,
      ciroId: user.ciroId,
      ...(isStranger ? {} : { phoneNumber: user.phoneNumber }),
      avatarUrl: visibility.profilePhoto ? user.avatarUrl : '',
      isOnline: visibility.lastSeen && user.isOnline === true,
      location: {
        type: 'Point',
        coordinates: isStranger ? [coarsen(lng), coarsen(lat)] : [lng, lat],
      },
      locationUpdatedAt: isoString(user.locationUpdatedAt),
      sharedGroupIds: sharedGroupIdsByMember.get(id) ?? [],
      ...(isStranger ? { isCoarse: true } : {}),
      ...(hasActiveStatus ? { hasActiveStatus: true } : {}),
    };
  }
}
