import { useState, useCallback, useEffect } from 'react';
import favoritesStorage, { type FavoritePrompt } from '@extension/storage/lib/prompt/favorites';

/** The store seeds its first three entries with old examples ("Star us", "Follow us"); only what the person saved is shown. */
const isUsers = (prompt: FavoritePrompt) => prompt.id > 3;

export const useFavoritePrompts = () => {
    const [favoritePrompts, setFavoritePrompts] = useState<FavoritePrompt[]>([]);

    const loadFavorites = useCallback(async () => {
        try {
            const prompts = await favoritesStorage.getAllPrompts();
            setFavoritePrompts(prompts.filter(isUsers));
        } catch (error) {
            console.error('Failed to load favorite prompts:', error);
        }
    }, []);

    const handleBookmarkDelete = useCallback(async (id: number) => {
        try {
            await favoritesStorage.removePrompt(id);
            await loadFavorites();
        } catch (error) {
            console.error('Failed to delete favorite prompt:', error);
        }
    }, [loadFavorites]);

    const addFavoritePrompt = useCallback(async (title: string, content: string) => {
        try {
            await favoritesStorage.addPrompt(title, content);
            await loadFavorites();
        } catch (error) {
            console.error('Failed to add favorite prompt:', error);
        }
    }, [loadFavorites]);

    useEffect(() => {
        loadFavorites();
    }, [loadFavorites]);

    return {
        favoritePrompts,
        handleBookmarkDelete,
        addFavoritePrompt,
    };
};
