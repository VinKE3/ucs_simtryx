import { NextResponse } from 'next/server';
import { simtryxClient } from '@/lib/simtryx';

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const forceRefresh = searchParams.get('refresh') === 'true';
    const simulations = await simtryxClient.getAllSimulations({
      includeDetails: true,
      forceRefresh,
    });
    return NextResponse.json({
      success: true,
      count: simulations.length,
      simulations,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json(
      { success: false, error: msg },
      { status: 500 }
    );
  }
}
