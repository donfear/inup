import type {
  PackageSelectionState,
  PersistedFilters,
  VulnerabilityDisplayOptions,
} from '../../../shared/types'
import { showsVulnerability } from '../../audit'

export interface FilterState extends PersistedFilters {
  filterMode: boolean // Whether we're in filter/search input mode
  filterQuery: string // Current filter/search query
}

export class FilterManager {
  private state: FilterState

  constructor(initial?: Partial<PersistedFilters>) {
    this.state = {
      filterMode: false,
      filterQuery: '',
      showDependencies: initial?.showDependencies ?? true,
      showDevDependencies: initial?.showDevDependencies ?? true,
      showPeerDependencies: initial?.showPeerDependencies ?? true,
      showOptionalDependencies: initial?.showOptionalDependencies ?? true,
      showOnlyVulnerable: initial?.showOnlyVulnerable ?? false,
      showCooldownHeld: initial?.showCooldownHeld ?? false,
    }
  }

  /** Snapshot of the persistable filter toggles (no transient search state). */
  getPersistableState(): PersistedFilters {
    return {
      showDependencies: this.state.showDependencies,
      showDevDependencies: this.state.showDevDependencies,
      showPeerDependencies: this.state.showPeerDependencies,
      showOptionalDependencies: this.state.showOptionalDependencies,
      showOnlyVulnerable: this.state.showOnlyVulnerable,
      showCooldownHeld: this.state.showCooldownHeld,
    }
  }

  getState(): FilterState {
    return { ...this.state }
  }

  isFilterMode(): boolean {
    return this.state.filterMode
  }

  getFilterQuery(): string {
    return this.state.filterQuery
  }

  enterFilterMode(preserveQuery: boolean = false): void {
    this.state.filterMode = true
    if (!preserveQuery) {
      this.state.filterQuery = ''
    }
  }

  exitFilterMode(clearQuery: boolean = false): void {
    this.state.filterMode = false
    if (clearQuery) {
      this.state.filterQuery = ''
    }
  }

  updateFilterQuery(query: string): void {
    this.state.filterQuery = query
  }

  appendToFilterQuery(char: string): void {
    this.state.filterQuery += char
  }

  deleteFromFilterQuery(): void {
    if (this.state.filterQuery.length > 0) {
      this.state.filterQuery = this.state.filterQuery.slice(0, -1)
    }
  }

  toggleDependencyType(
    type: 'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies'
  ): void {
    switch (type) {
      case 'dependencies':
        this.state.showDependencies = !this.state.showDependencies
        break
      case 'devDependencies':
        this.state.showDevDependencies = !this.state.showDevDependencies
        break
      case 'peerDependencies':
        this.state.showPeerDependencies = !this.state.showPeerDependencies
        break
      case 'optionalDependencies':
        this.state.showOptionalDependencies = !this.state.showOptionalDependencies
        break
    }
  }

  toggleVulnerableFilter(): void {
    this.state.showOnlyVulnerable = !this.state.showOnlyVulnerable
  }

  /**
   * Reveal the packages the release-age cooldown emptied out. They carry no selectable
   * upgrade, so they stay out of the list by default — but a header count nobody can act
   * on is worse than no header count, and this is how you reach them.
   */
  toggleCooldownHeldFilter(): void {
    this.state.showCooldownHeld = !this.state.showCooldownHeld
  }

  isCooldownHeldFilterActive(): boolean {
    return this.state.showCooldownHeld
  }

  isVulnerableFilterActive(): boolean {
    return this.state.showOnlyVulnerable
  }

  getActiveFilterLabel(): string {
    const activeTypes: string[] = []
    if (this.state.showDependencies) activeTypes.push('Deps')
    if (this.state.showDevDependencies) activeTypes.push('Dev')
    if (this.state.showPeerDependencies) activeTypes.push('Peer')
    if (this.state.showOptionalDependencies) activeTypes.push('Optional')

    if (activeTypes.length === 0) return 'None'
    let label = activeTypes.join(', ')
    if (this.state.showOnlyVulnerable) label = `${label} (vulnerable only)`
    if (this.state.showCooldownHeld) label = `${label} (+ cooldown held)`
    return label
  }

  /**
   * Whether a row passes the filters. The test keeps to the filters as they are now, also after
   * somebody changes them.
   */
  matcher(options: VulnerabilityDisplayOptions = {}): (state: PackageSelectionState) => boolean {
    const { showOnlyVulnerable, showCooldownHeld, ...filters } = this.state
    const query = filters.filterQuery.toLowerCase()
    const showsType = (type: PackageSelectionState['type']): boolean => {
      switch (type) {
        case 'dependencies':
          return filters.showDependencies
        case 'devDependencies':
          return filters.showDevDependencies
        case 'peerDependencies':
          return filters.showPeerDependencies
        case 'optionalDependencies':
          return filters.showOptionalDependencies
        default:
          return true
      }
    }

    return (state) => {
      if (!state.name.toLowerCase().includes(query) || !showsType(state.type)) return false
      // Hide rows that exist only to report a hold, unless they were asked for. The list
      // means "things you can upgrade"; a row with nothing to select dilutes that. One with a
      // known vulnerability stays: only the cooldown keeps it from being on the list already.
      const listed = !state.heldOnly || (showCooldownHeld && Boolean(state.heldByCooldown))
      if (listed && !showOnlyVulnerable) return true
      return showsVulnerability(state, options)
    }
  }

  getFilteredStates(
    allStates: PackageSelectionState[],
    options?: VulnerabilityDisplayOptions
  ): PackageSelectionState[] {
    return allStates.filter(this.matcher(options))
  }
}
