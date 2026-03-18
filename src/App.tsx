import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { MapContainer, TileLayer, Marker, Popup, Polyline, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { motion, AnimatePresence } from 'motion/react';
import { 
  Map as MapIcon, 
  Grid, 
  Upload, 
  X, 
  ChevronLeft, 
  ChevronRight, 
  Trash2, 
  Calendar, 
  MapPin,
  Clock,
  Compass,
  Layers,
  Play,
  Maximize2
} from 'lucide-react';
import { useDropzone } from 'react-dropzone';
import { format } from 'date-fns';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import Dexie, { type Table } from 'dexie';
import ExifReader from 'exifreader';

// --- Utils ---
function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

function safeParseDate(dateStr: string | null | undefined): Date {
  if (!dateStr) return new Date();
  
  // Handle EXIF format: "YYYY:MM:DD HH:MM:SS" -> "YYYY-MM-DDTHH:MM:SS"
  let normalized = dateStr;
  if (/^\d{4}:\d{2}:\d{2}/.test(dateStr)) {
    normalized = dateStr.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3').replace(' ', 'T');
  }
  
  const date = new Date(normalized);
  return isNaN(date.getTime()) ? new Date() : date;
}

// --- Database ---
class PhotoAtlasDatabase extends Dexie {
  photos!: Table<Photo>;
  trips!: Table<Trip>;

  constructor() {
    super('PhotoAtlasDB');
    this.version(1).stores({
      photos: '++id, filename, timestamp, trip_id',
      trips: '++id, name, start_date'
    });
  }
}

const db = new PhotoAtlasDatabase();

// --- Types ---
interface Photo {
  id?: number;
  filename: string;
  blob: Blob;
  url: string; // Generated via URL.createObjectURL
  latitude: number | null;
  longitude: number | null;
  timestamp: string;
  caption: string | null;
  trip_id: number | null;
}

interface Trip {
  id?: number;
  name: string;
  start_date: string;
  end_date: string;
  center_lat: number;
  center_lng: number;
}

// --- Components ---

const PhotoMarker = ({ photo, onClick }: { photo: Photo; onClick: () => void; key?: any }) => {
  if (photo.latitude === null || photo.longitude === null) return null;

  const icon = L.divIcon({
    className: 'custom-marker',
    html: `<img src="${photo.url}" alt="" />`,
    iconSize: [40, 40],
    iconAnchor: [20, 20],
  });

  return (
    <Marker 
      position={[photo.latitude, photo.longitude]} 
      icon={icon}
      eventHandlers={{
        click: onClick
      }}
    >
      <Popup>
        <div className="flex flex-col">
          <img src={photo.url} alt="" className="w-full h-32 object-cover" />
          <div className="p-3">
            <p className="text-xs font-medium text-white/90 truncate">{photo.filename}</p>
            <p className="text-[10px] text-white/50 mt-1">
              {format(safeParseDate(photo.timestamp), 'MMM d, yyyy')}
            </p>
          </div>
        </div>
      </Popup>
    </Marker>
  );
};

const MapController = ({ center, zoom }: { center: [number, number] | null; zoom: number }) => {
  const map = useMap();
  useEffect(() => {
    if (center) {
      map.flyTo(center, zoom, { duration: 1.5 });
    }
  }, [center, zoom, map]);
  return null;
};

export default function App() {
  const [view, setView] = useState<'map' | 'gallery'>('map');
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [selectedPhoto, setSelectedPhoto] = useState<Photo | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [mapCenter, setMapCenter] = useState<[number, number] | null>(null);
  const [mapZoom, setMapZoom] = useState(3);
  const [timeFilter, setTimeFilter] = useState<number>(100); // 0-100 percentage
  const [isReplaying, setIsReplaying] = useState(false);

  const loadData = async () => {
    const allPhotos = await db.photos.toArray();
    // Create URLs for blobs
    const photosWithUrls = allPhotos.map(p => ({
      ...p,
      url: URL.createObjectURL(p.blob)
    }));
    setPhotos(photosWithUrls);
    
    const allTrips = await db.trips.toArray();
    setTrips(allTrips);
  };

  useEffect(() => {
    loadData();
    return () => {
      // Cleanup URLs
      photos.forEach(p => URL.revokeObjectURL(p.url));
    };
  }, []);

  const filteredPhotos = useMemo(() => {
    if (timeFilter === 100) return photos;
    const sorted = [...photos].sort((a, b) => safeParseDate(a.timestamp).getTime() - safeParseDate(b.timestamp).getTime());
    const count = Math.ceil((timeFilter / 100) * sorted.length);
    return sorted.slice(0, count);
  }, [photos, timeFilter]);

  const detectTrips = async (currentPhotos: Photo[]) => {
    await db.trips.clear();
    await db.photos.where('trip_id').notEqual(0).modify({ trip_id: null });

    const validPhotos = currentPhotos
      .filter(p => p.latitude !== null && p.longitude !== null)
      .sort((a, b) => safeParseDate(a.timestamp).getTime() - safeParseDate(b.timestamp).getTime());
    
    if (validPhotos.length === 0) return;

    let currentTripPhotos: Photo[] = [];
    const tripsToCreate: Photo[][] = [];

    const DISTANCE_THRESHOLD = 50; // km
    const TIME_THRESHOLD = 3 * 24 * 60 * 60 * 1000; // 3 days

    function getDistance(lat1: number, lon1: number, lat2: number, lon2: number) {
      const R = 6371;
      const dLat = (lat2 - lat1) * Math.PI / 180;
      const dLon = (lon2 - lon1) * Math.PI / 180;
      const a = 
        Math.sin(dLat/2) * Math.sin(dLat/2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
        Math.sin(dLon/2) * Math.sin(dLon/2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
      return R * c;
    }

    for (let i = 0; i < validPhotos.length; i++) {
      const photo = validPhotos[i];
      if (currentTripPhotos.length === 0) {
        currentTripPhotos.push(photo);
      } else {
        const lastPhoto = currentTripPhotos[currentTripPhotos.length - 1];
        const dist = getDistance(lastPhoto.latitude!, lastPhoto.longitude!, photo.latitude!, photo.longitude!);
        const timeDiff = Math.abs(safeParseDate(photo.timestamp).getTime() - safeParseDate(lastPhoto.timestamp).getTime());

        if (dist < DISTANCE_THRESHOLD || timeDiff < TIME_THRESHOLD) {
          currentTripPhotos.push(photo);
        } else {
          tripsToCreate.push([...currentTripPhotos]);
          currentTripPhotos = [photo];
        }
      }
    }
    if (currentTripPhotos.length > 0) {
      tripsToCreate.push(currentTripPhotos);
    }

    for (let i = 0; i < tripsToCreate.length; i++) {
      const tripPhotos = tripsToCreate[i];
      if (tripPhotos.length < 2) continue;

      const start = tripPhotos[0].timestamp;
      const end = tripPhotos[tripPhotos.length - 1].timestamp;
      const avgLat = tripPhotos.reduce((sum, p) => sum + p.latitude!, 0) / tripPhotos.length;
      const avgLng = tripPhotos.reduce((sum, p) => sum + p.longitude!, 0) / tripPhotos.length;
      
      const tripName = `Trip ${i + 1} - ${safeParseDate(start).toLocaleDateString()}`;
      
      const tripId = await db.trips.add({
        name: tripName,
        start_date: start,
        end_date: end,
        center_lat: avgLat,
        center_lng: avgLng
      });

      for (const p of tripPhotos) {
        await db.photos.update(p.id!, { trip_id: tripId as number });
      }
    }
  };

  const onDrop = useCallback(async (acceptedFiles: File[]) => {
    setIsUploading(true);
    for (const file of acceptedFiles) {
      try {
        const arrayBuffer = await file.arrayBuffer();
        const tags = ExifReader.load(arrayBuffer);
        
        let latitude: number | null = null;
        let longitude: number | null = null;
        let timestamp: string = new Date().toISOString();

        if (tags.GPSLatitude && tags.GPSLongitude) {
          latitude = tags.GPSLatitude.description as any;
          longitude = tags.GPSLongitude.description as any;
          
          if (typeof latitude === 'string') latitude = parseFloat(latitude);
          if (typeof longitude === 'string') longitude = parseFloat(longitude);

          if (tags.GPSLatitudeRef?.value?.[0] === 'S') latitude = -Math.abs(latitude!);
          if (tags.GPSLongitudeRef?.value?.[0] === 'W') longitude = -Math.abs(longitude!);
        }

        if (tags.DateTimeOriginal) {
          timestamp = tags.DateTimeOriginal.description as string;
        } else if (tags.DateTime) {
          timestamp = tags.DateTime.description as string;
        }

        await db.photos.add({
          filename: file.name,
          blob: file,
          url: '', // Temporary
          latitude,
          longitude,
          timestamp,
          caption: null,
          trip_id: null
        });
      } catch (err) {
        console.error('Processing failed:', err);
      }
    }
    const currentPhotos = await db.photos.toArray();
    await detectTrips(currentPhotos);
    await loadData();
    setIsUploading(false);
  }, []);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({ 
    onDrop,
    accept: { 'image/*': ['.jpeg', '.jpg', '.png'] }
  } as any);

  const handleDelete = async (id: number) => {
    if (!confirm('Delete this memory?')) return;
    await db.photos.delete(id);
    const currentPhotos = await db.photos.toArray();
    await detectTrips(currentPhotos);
    setSelectedPhoto(null);
    loadData();
  };

  const startReplay = () => {
    setIsReplaying(true);
    const sorted = [...filteredPhotos]
      .filter(p => p.latitude !== null)
      .sort((a, b) => safeParseDate(a.timestamp).getTime() - safeParseDate(b.timestamp).getTime());
    
    if (sorted.length === 0) {
      setIsReplaying(false);
      return;
    }

    let i = 0;
    const interval = setInterval(() => {
      if (i >= sorted.length) {
        clearInterval(interval);
        setIsReplaying(false);
        return;
      }
      const p = sorted[i];
      setMapCenter([p.latitude!, p.longitude!]);
      setMapZoom(12);
      i++;
    }, 2000);
  };

  const routePoints = useMemo(() => {
    return filteredPhotos
      .filter(p => p.latitude !== null && p.longitude !== null)
      .sort((a, b) => safeParseDate(a.timestamp).getTime() - safeParseDate(b.timestamp).getTime())
      .map(p => [p.latitude!, p.longitude!] as [number, number]);
  }, [filteredPhotos]);

  return (
    <div className="h-screen w-screen bg-[#0a0a0a] text-white overflow-hidden flex flex-col font-sans">
      {/* Header */}
      <header className="h-16 border-b border-white/10 flex items-center justify-between px-6 z-50 bg-[#0a0a0a]/80 backdrop-blur-md">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 bg-indigo-600 rounded-lg flex items-center justify-center">
            <Compass className="w-5 h-5 text-white" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight">PhotoAtlas</h1>
        </div>

        <div className="flex items-center bg-white/5 rounded-full p-1 border border-white/10">
          <button 
            onClick={() => setView('map')}
            className={cn(
              "flex items-center gap-2 px-4 py-1.5 rounded-full text-sm font-medium transition-all",
              view === 'map' ? "bg-white text-black shadow-lg" : "text-white/60 hover:text-white"
            )}
          >
            <MapIcon className="w-4 h-4" />
            Map
          </button>
          <button 
            onClick={() => setView('gallery')}
            className={cn(
              "flex items-center gap-2 px-4 py-1.5 rounded-full text-sm font-medium transition-all",
              view === 'gallery' ? "bg-white text-black shadow-lg" : "text-white/60 hover:text-white"
            )}
          >
            <Grid className="w-4 h-4" />
            Gallery
          </button>
        </div>

        <div className="flex items-center gap-4">
          <button 
            {...getRootProps()}
            className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 text-white px-4 py-2 rounded-full text-sm font-medium transition-colors cursor-pointer"
          >
            <input {...getInputProps()} />
            <Upload className="w-4 h-4" />
            Upload
          </button>
        </div>
      </header>

      <main className="flex-1 relative">
        <AnimatePresence mode="wait">
          {view === 'map' ? (
            <motion.div 
              key="map"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="h-full w-full relative"
            >
              <MapContainer 
                center={[20, 0]} 
                zoom={3} 
                className="h-full w-full"
                zoomControl={false}
              >
                <TileLayer
                  url="https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
                />
                <MapController center={mapCenter} zoom={mapZoom} />
                
                {filteredPhotos.map(photo => (
                  <PhotoMarker 
                    key={photo.id} 
                    photo={photo} 
                    onClick={() => setSelectedPhoto(photo)} 
                  />
                ))}

                {routePoints.length > 1 && (
                  <Polyline 
                    positions={routePoints} 
                    color="#6366f1" 
                    weight={2} 
                    dashArray="5, 10"
                    opacity={0.6}
                  />
                )}
              </MapContainer>

              {/* Map Floating Controls */}
              <div className="absolute top-6 left-6 z-[1000] flex flex-col gap-3">
                <div className="bg-[#1a1a1a]/90 backdrop-blur-md border border-white/10 rounded-2xl p-4 w-64 shadow-2xl">
                  <h3 className="text-sm font-semibold mb-3 flex items-center gap-2">
                    <Calendar className="w-4 h-4 text-indigo-400" />
                    Timeline
                  </h3>
                  <input 
                    type="range" 
                    min="0" 
                    max="100" 
                    value={timeFilter}
                    onChange={(e) => setTimeFilter(parseInt(e.target.value))}
                    className="w-full h-1.5 bg-white/10 rounded-lg appearance-none cursor-pointer accent-indigo-500"
                  />
                  <div className="flex justify-between mt-2 text-[10px] text-white/40 uppercase tracking-widest font-bold">
                    <span>Past</span>
                    <span>Present</span>
                  </div>
                </div>

                <div className="bg-[#1a1a1a]/90 backdrop-blur-md border border-white/10 rounded-2xl p-4 w-64 shadow-2xl">
                  <h3 className="text-sm font-semibold mb-3 flex items-center gap-2">
                    <MapPin className="w-4 h-4 text-indigo-400" />
                    Recent Trips
                  </h3>
                  <div className="space-y-2 max-h-48 overflow-y-auto pr-2 custom-scrollbar">
                    {trips.length === 0 && <p className="text-xs text-white/40 italic">No trips detected yet.</p>}
                    {trips.map(trip => (
                      <button 
                        key={trip.id}
                        onClick={() => {
                          setMapCenter([trip.center_lat, trip.center_lng]);
                          setMapZoom(10);
                        }}
                        className="w-full text-left p-2 rounded-lg hover:bg-white/5 transition-colors group"
                      >
                        <p className="text-xs font-medium group-hover:text-indigo-400 transition-colors">{trip.name}</p>
                        <p className="text-[10px] text-white/40">{format(safeParseDate(trip.start_date), 'MMM yyyy')}</p>
                      </button>
                    ))}
                  </div>
                </div>

                <button 
                  onClick={startReplay}
                  disabled={isReplaying || filteredPhotos.length === 0}
                  className="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white p-3 rounded-full shadow-xl transition-all flex items-center justify-center gap-2 text-sm font-medium"
                >
                  <Play className="w-4 h-4 fill-current" />
                  {isReplaying ? 'Replaying...' : 'Replay Journey'}
                </button>
              </div>
            </motion.div>
          ) : (
            <motion.div 
              key="gallery"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 20 }}
              className="h-full w-full overflow-y-auto p-8 custom-scrollbar"
            >
              <div className="max-w-7xl mx-auto">
                <div className="flex items-end justify-between mb-8">
                  <div>
                    <h2 className="text-3xl font-bold tracking-tight">Your Memories</h2>
                    <p className="text-white/50 mt-1">{photos.length} photos captured across the globe.</p>
                  </div>
                </div>

                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
                  {photos.map(photo => (
                    <motion.div 
                      key={photo.id}
                      layoutId={`photo-${photo.id}`}
                      onClick={() => setSelectedPhoto(photo)}
                      className="aspect-square rounded-xl overflow-hidden cursor-pointer group relative bg-white/5"
                    >
                      <img 
                        src={photo.url} 
                        alt="" 
                        className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-110"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex flex-col justify-end p-4">
                        <p className="text-xs font-medium truncate">{photo.filename}</p>
                        <p className="text-[10px] text-white/70 mt-1 flex items-center gap-1">
                          <Clock className="w-3 h-3" />
                          {format(safeParseDate(photo.timestamp), 'MMM d, yyyy')}
                        </p>
                      </div>
                      {photo.latitude === null && (
                        <div className="absolute top-2 right-2 bg-amber-500/90 text-black p-1 rounded-md">
                          <MapPin className="w-3 h-3" />
                        </div>
                      )}
                    </motion.div>
                  ))}
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {/* Photo Viewer Modal */}
      <AnimatePresence>
        {selectedPhoto && (
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[2000] bg-black/95 backdrop-blur-xl flex items-center justify-center p-4 md:p-12"
          >
            <button 
              onClick={() => setSelectedPhoto(null)}
              className="absolute top-8 right-8 text-white/60 hover:text-white transition-colors p-2 hover:bg-white/10 rounded-full"
            >
              <X className="w-8 h-8" />
            </button>

            <div className="w-full h-full flex flex-col md:flex-row gap-8 max-w-7xl mx-auto">
              <div className="flex-1 flex items-center justify-center relative group">
                <img 
                  src={selectedPhoto.url} 
                  alt="" 
                  className="max-w-full max-h-full object-contain rounded-lg shadow-2xl"
                />
                
                <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-4 opacity-0 group-hover:opacity-100 transition-opacity">
                   <button className="p-3 bg-white/10 hover:bg-white/20 rounded-full backdrop-blur-md transition-colors">
                      <ChevronLeft className="w-6 h-6" />
                   </button>
                   <button className="p-3 bg-white/10 hover:bg-white/20 rounded-full backdrop-blur-md transition-colors">
                      <ChevronRight className="w-6 h-6" />
                   </button>
                </div>
              </div>

              <div className="w-full md:w-80 flex flex-col gap-6">
                <div>
                  <h2 className="text-xl font-bold truncate">{selectedPhoto.filename}</h2>
                  <p className="text-white/40 text-sm mt-1">Captured on {format(safeParseDate(selectedPhoto.timestamp), 'MMMM d, yyyy')}</p>
                </div>

                <div className="space-y-4">
                  <div className="bg-white/5 rounded-2xl p-4 border border-white/10">
                    <h3 className="text-xs font-bold uppercase tracking-widest text-white/40 mb-3">Location</h3>
                    {selectedPhoto.latitude !== null ? (
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 bg-indigo-500/20 rounded-lg flex items-center justify-center">
                          <MapPin className="w-5 h-5 text-indigo-400" />
                        </div>
                        <div>
                          <p className="text-sm font-medium">GPS Coordinates</p>
                          <p className="text-xs text-white/40">{selectedPhoto.latitude.toFixed(4)}, {selectedPhoto.longitude?.toFixed(4)}</p>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-3">
                        <p className="text-xs text-amber-400 flex items-center gap-2">
                          <Compass className="w-4 h-4" />
                          No GPS data found in EXIF.
                        </p>
                        <button className="w-full py-2 bg-white/10 hover:bg-white/20 rounded-lg text-xs font-medium transition-colors">
                          Set Location Manually
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="bg-white/5 rounded-2xl p-4 border border-white/10">
                    <h3 className="text-xs font-bold uppercase tracking-widest text-white/40 mb-3">Details</h3>
                    <div className="space-y-3">
                      <div className="flex items-center justify-between text-sm">
                        <span className="text-white/40">Trip</span>
                        <span>{trips.find(t => t.id === selectedPhoto.trip_id)?.name || 'None'}</span>
                      </div>
                      <div className="flex items-center justify-between text-sm">
                        <span className="text-white/40">Format</span>
                        <span className="uppercase">{selectedPhoto.filename.split('.').pop()}</span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="mt-auto pt-6 border-t border-white/10 flex gap-3">
                  <button 
                    onClick={() => handleDelete(selectedPhoto.id!)}
                    className="flex-1 py-3 bg-red-500/10 hover:bg-red-500/20 text-red-500 rounded-xl text-sm font-semibold transition-colors flex items-center justify-center gap-2"
                  >
                    <Trash2 className="w-4 h-4" />
                    Delete Memory
                  </button>
                  <button className="p-3 bg-white/10 hover:bg-white/20 rounded-xl transition-colors">
                    <Maximize2 className="w-5 h-5" />
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Upload Progress Overlay */}
      <AnimatePresence>
        {isUploading && (
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[3000] bg-black/60 backdrop-blur-sm flex items-center justify-center"
          >
            <div className="bg-[#1a1a1a] border border-white/10 rounded-3xl p-8 flex flex-col items-center gap-4 shadow-2xl">
              <div className="w-12 h-12 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin" />
              <div className="text-center">
                <h3 className="font-bold">Processing Memories</h3>
                <p className="text-sm text-white/40 mt-1">Extracting EXIF data and mapping locations...</p>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Drag Overlay */}
      <AnimatePresence>
        {isDragActive && (
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[4000] bg-indigo-600/90 backdrop-blur-md flex items-center justify-center"
          >
            <div className="flex flex-col items-center gap-6 text-white">
              <div className="w-24 h-24 bg-white/20 rounded-full flex items-center justify-center animate-bounce">
                <Upload className="w-12 h-12" />
              </div>
              <h2 className="text-4xl font-bold">Drop to Atlas</h2>
              <p className="text-xl text-white/70">Add these photos to your world map.</p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <style>{`
        .custom-scrollbar::-webkit-scrollbar {
          width: 6px;
        }
        .custom-scrollbar::-webkit-scrollbar-track {
          background: transparent;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb {
          background: rgba(255, 255, 255, 0.1);
          border-radius: 10px;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover {
          background: rgba(255, 255, 255, 0.2);
        }
      `}</style>
    </div>
  );
}
