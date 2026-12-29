export type ScanTiming = Partial<Record<
	'prepare' | 'decode' | 'index' | 'objects' | 'tree' | 'diff' | 'digest' | 'stage' | 'lock' | 'confirm' | 'sample',
	number
>>;
