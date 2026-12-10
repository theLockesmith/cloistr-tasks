import React, { useState, useEffect } from 'react';
import { Header, Footer } from '@cloistr/ui/components';
import { useAuth } from './AuthContext';
import TaskListModal from './TaskListModal';
import UserSettings from './UserSettings';
import AddListModal from './AddListModal';
import AddTaskModal from './AddTaskModal';
import DragDropList from './DragDropList';
import LabelManager from './LabelManager';
import BoardView from './BoardView';
import { isSharedList, shareLabel, canWriteList } from '../lib/accessHelpers';
import { registerServiceWorkerIfGranted } from '../lib/push';
import { serviceConfig } from '../lib/serviceConfig';
import { parseCardPath, showCardInAddressBar } from '../lib/cardLink';
import { useEscapeKey } from '../lib/escapeKey';

function AuthenticatedApp() {
  const { user, logout, apiCall, formatPubkey } = useAuth();
  const [lists, setLists] = useState([]);
  const [selectedList, setSelectedList] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showAddList, setShowAddList] = useState(false);
  const [showAddTask, setShowAddTask] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showLabelManager, setShowLabelManager] = useState(false);
  // Deep link: the card BoardView should open once its board has loaded, and
  // the message shown when a /card/<id> link cannot be opened.
  const [linkedCardId, setLinkedCardId] = useState(null);
  const [cardLinkError, setCardLinkError] = useState(null);
  
  const [userSettings, setUserSettings] = useState({
    previewTaskCount: 5,
    showCompletedInPreview: true,
    theme: 'system',
    resetEnabled: true,
    resetTime: '06:00',
    resetDays: 'daily',
    customResetDays: []
  });

  const [taskPreviews, setTaskPreviews] = useState({});

  // Re-fetch all data when the active identity changes (key switch re-scopes
  // the tasks backend JWT to a different pubkey via AuthContext's re-auth).
  // Depend on user?.pubkey so a key switch causes a fresh load for the new
  // identity without requiring a page reload. Reset transient UI state so
  // stale data from the previous identity doesn't linger between renders.
  useEffect(() => {
    setLists([]);
    setSelectedList(null);
    setTaskPreviews({});
    setLoading(true);
    loadLists().then(openLinkedCard);
    loadUserSettings();
  }, [user?.pubkey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Re-register the service worker on app load if the user already granted
  // notification permission in a previous session — otherwise a returning
  // user with push enabled would silently stop receiving notifications
  // after a browser restart clears the in-memory registration.
  useEffect(() => {
    registerServiceWorkerIfGranted().catch((err) => {
      console.error('Service worker registration failed:', err);
    });
  }, []);

  useEffect(() => {
    const theme = userSettings.theme === 'system' 
      ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      : userSettings.theme;
    document.documentElement.setAttribute('data-theme', theme);
  }, [userSettings.theme]);

  useEffect(() => {
    if (userSettings.theme === 'system') {
      const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      const handleChange = () => {
        document.documentElement.setAttribute('data-theme', 
          mediaQuery.matches ? 'dark' : 'light'
        );
      };
      
      mediaQuery.addEventListener('change', handleChange);
      return () => mediaQuery.removeEventListener('change', handleChange);
    }
  }, [userSettings.theme]);

  useEscapeKey(() => {
    if (showSettings) setShowSettings(false);
    else if (showAddList) setShowAddList(false);
    else if (showAddTask) setShowAddTask(false);
    else if (selectedList) setSelectedList(null);
  });

  const loadLists = async () => {
    try {
      const response = await apiCall('/lists');
      if (response.ok) {
        const data = await response.json();
        setLists(data);
        data.forEach(list => loadTaskPreview(list.id));
        return data;
      }
    } catch (error) {
      console.error('Error loading lists:', error);
    } finally {
      setLoading(false);
    }
    return null;
  };

  // A cold load of /card/<id> (including one that went through sign-in
  // first, since the login screen leaves the path alone) opens the board that
  // holds the card, and BoardView then opens the card itself. A card that does
  // not exist and one on a board this identity cannot see get the same
  // message: the backend deliberately does not tell them apart.
  const openLinkedCard = async (loadedLists) => {
    const cardId = parseCardPath(window.location.pathname);
    if (!cardId) return;
    setCardLinkError(null);
    const notFound = 'Card #' + cardId + " doesn't exist, or this account can't see it.";
    const retry = 'Card #' + cardId + ' could not be opened. Try again in a moment.';
    // Lists failed to load: the card may well exist, so do not call it missing.
    if (!loadedLists) {
      setCardLinkError(retry);
      return;
    }
    try {
      const response = await apiCall('/cards/' + cardId);
      const listId = response.ok ? (await response.json()).list_id : null;
      const board = listId ? loadedLists.find(l => l.id === listId) : null;
      if (board) {
        setLinkedCardId(cardId);
        setSelectedList(board);
        return;
      }
      setCardLinkError(response.ok || response.status === 404 ? notFound : retry);
    } catch (error) {
      console.error('Error opening linked card:', error);
      setCardLinkError(retry);
    }
    showCardInAddressBar(null);
  };

  const loadUserSettings = async () => {
    try {
      const response = await apiCall('/user/profile');
      if (response.ok) {
        const data = await response.json();
        setUserSettings(prev => ({
          ...prev,
          previewTaskCount: data.preview_task_count || 5,
          showCompletedInPreview: data.show_completed_in_preview !== false,
          theme: data.theme || 'system',
          resetEnabled: data.reset_enabled !== false,
          resetTime: data.reset_time || '06:00',
          resetDays: data.reset_days || 'daily',
          customResetDays: data.custom_reset_days || []
        }));
      }
    } catch (error) {
      console.error('Error loading user settings:', error);
    }
  };

  const loadTaskPreview = async (listId) => {
    try {
      const response = await apiCall('/lists/' + listId + '/tasks');
      if (response.ok) {
        const tasks = await response.json();
        setTaskPreviews(prev => ({
          ...prev,
          [listId]: tasks
        }));
      }
    } catch (error) {
      console.error('Error loading task preview:', error);
    }
  };

  const toggleTaskFromPreview = async (taskId, listId) => {
    try {
      const response = await apiCall('/tasks/' + taskId + '/toggle', {
        method: 'POST',
      });
      
      if (response.ok) {
        loadTaskPreview(listId);
        loadLists();
      }
    } catch (error) {
      console.error('Error toggling task from preview:', error);
    }
  };

  const reorderLists = async (newListOrder) => {
    setLists(newListOrder);

    try {
      // Only send sort-order updates for lists the user owns.  Shared lists
      // appear in the grid but the PUT endpoint requires owner access; sending
      // a PUT for a shared list returns 403 (not an auth failure, but it used
      // to trigger a false logout before the apiCall fix).
      const updatePromises = newListOrder.map((list, index) => {
        if (isSharedList(list)) return Promise.resolve();
        return apiCall('/lists/' + list.id, {
          method: 'PUT',
          body: JSON.stringify({ sortOrder: index + 1 })
        });
      });

      await Promise.all(updatePromises);
    } catch (error) {
      console.error('Error updating list order:', error);
      loadLists();
    }
  };

  // Board settings were saved. Merge rather than replace: the server returns
  // the bare row, without the caller's `access`. The open board needs it too,
  // or reopening its settings would start from the old values and saving again
  // would undo the first save (including public/private).
  const applyListUpdate = (updated) => {
    setLists(prev => prev.map(l => (l.id === updated.id ? { ...l, ...updated } : l)));
    setSelectedList(prev => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
  };

  const removeList = (listId) => {
    setLists(prev => prev.filter(l => l.id !== listId));
  };

  const getCompletionPercentage = (list) => {
    const total = Number(list.total_tasks) || 0;
    const completed = Number(list.completed_tasks) || 0;
    
    if (total === 0) return 0;
    return Math.round((completed / total) * 100);
  };

  const getProgressColor = (percentage) => {
    if (percentage === 0) return 'var(--cloistr-error)';
    if (percentage === 100) return 'var(--cloistr-success)';
    // interpolate between error and success via warning midpoint
    if (percentage < 50) return 'color-mix(in srgb, var(--cloistr-warning) ' + (percentage * 2) + '%, var(--cloistr-error))';
    return 'color-mix(in srgb, var(--cloistr-success) ' + ((percentage - 50) * 2) + '%, var(--cloistr-warning))';
  };

  const getTaskPreviewForList = (listId) => {
    const tasks = taskPreviews[listId] || [];
    const incompleteTasks = tasks.filter(task => !task.completed_at);
    const completedTasks = tasks.filter(task => task.completed_at);
    
    let previewTasks;
    if (userSettings.showCompletedInPreview) {
      previewTasks = [...incompleteTasks, ...completedTasks].slice(0, userSettings.previewTaskCount);
    } else {
      previewTasks = incompleteTasks.slice(0, userSettings.previewTaskCount);
    }
    
    return previewTasks;
  };

  const getCurrentDate = () => {
    return new Date().toLocaleDateString('en-US', { 
      weekday: 'long', 
      year: 'numeric', 
      month: 'long', 
      day: 'numeric' 
    });
  };

  if (loading) {
    return (
      <div className="app">
        <div className="loading">
          <div className="spinner"></div>
          <p>Loading your routines...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      {/* Feed the Header explicit auth state (tasks uses its own JWT session),
          so the navbar shows the signed-in user instead of "Sign In". */}
      <Header
        activeServiceId="tasks"
        auth={{ authenticated: true, pubkey: user?.pubkey, onLogout: logout }}
        signerUrl={serviceConfig.signerUrl}
      />

      <div className="main-content">
        {cardLinkError && (
          <div className="card-link-error" role="alert">
            <span>{cardLinkError}</span>
            <button type="button" className="btn btn-secondary btn-small" onClick={() => setCardLinkError(null)}>
              Dismiss
            </button>
          </div>
        )}

        <div className="page-header">
          <h1>Daily Task Manager</h1>
          <p className="date">{getCurrentDate()}</p>
          <div className="page-header-actions">
            <button
              className="btn btn-secondary btn-small"
              onClick={() => setShowLabelManager(true)}
              title="Manage Labels"
            >
              🏷 Labels
            </button>
            <button
              className="btn btn-secondary btn-small"
              onClick={() => setShowSettings(true)}
              title="Settings"
            >
              ⚙ Settings
            </button>
          </div>
        </div>
        <div className="dashboard">
          <div className="dashboard-header">
            <h2>Your Task Lists</h2>
            <button 
              className="btn btn-primary"
              onClick={() => setShowAddList(true)}
            >
              + Add List
            </button>
          </div>
          
          {lists.length === 0 ? (
            <div className="empty-state">
              <h3>No task lists yet!</h3>
              <p>Create your first task list to get started with organizing your daily routines.</p>
              <button 
                className="btn btn-primary"
                onClick={() => setShowAddList(true)}
              >
                Create Your First List
              </button>
            </div>
          ) : (
            <DragDropList
              items={lists}
              onReorder={reorderLists}
              itemKey="id"
              isGrid={true}
              className="lists-grid"
              renderItem={(list) => {
                const percentage = getCompletionPercentage(list);
                const previewTasks = getTaskPreviewForList(list.id);
                const totalTasks = taskPreviews[list.id]?.length || 0;
                
                return (
                  <div 
                    className="list-card"
                    onClick={() => setSelectedList(list)}
                  >
                    <div className="list-header">
                      <div 
                        className="list-icon"
                        style={{
                          backgroundColor: list.color || 'var(--primary)'
                        }}
                      >
                        {list.icon || list.name.charAt(0).toUpperCase()}
                      </div>
                      <div>
                        <h3>{list.name}</h3>
                        <p className="list-description">{list.description}</p>
                        {isSharedList(list) && (
                          <span
                            className={'access-badge' + (list.access === 'read' ? ' access-badge-read' : '')}
                            title={'Your access level: ' + list.access}
                          >
                            {shareLabel(list)}
                          </span>
                        )}
                      </div>
                    </div>
                    
                    {list.list_type === 'board' ? (
                      <div className="list-stats">
                        <p className="progress-text" style={{ fontStyle: 'italic' }}>
                          📋 Kanban Board
                        </p>
                      </div>
                    ) : (
                      <div className="list-stats">
                        <div className="progress-bar">
                          <div
                            className="progress-fill"
                            style={{
                              width: percentage + '%',
                              backgroundColor: getProgressColor(percentage)
                            }}
                          ></div>
                        </div>
                        <p className="progress-text">
                          {list.completed_tasks || 0}/{list.total_tasks || 0} completed ({percentage}%)
                        </p>
                      </div>
                    )}

                    <div className="task-preview">
                      <h4 style={{ 
                        fontSize: '1rem', 
                        fontWeight: '600', 
                        marginBottom: '0.75rem',
                        color: 'var(--text)'
                      }}>
                        {userSettings.showCompletedInPreview ? 'Tasks:' : 'Upcoming Tasks:'}
                      </h4>
                      
                      {previewTasks.length === 0 ? (
                        <p style={{ 
                          color: 'var(--text-secondary)', 
                          fontStyle: 'italic',
                          fontSize: '0.9rem'
                        }}>
                          {userSettings.showCompletedInPreview 
                            ? 'No tasks' 
                            : (totalTasks > 0 ? 'All tasks completed!' : 'No tasks')
                          }
                        </p>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                          {previewTasks.map(task => (
                            <div
                              key={task.id}
                              className="task-preview-item"
                              style={{
                                opacity: task.completed_at ? 0.6 : 1,
                                textDecoration: task.completed_at ? 'line-through' : 'none'
                              }}
                            >
                              <div
                                className="task-preview-checkbox"
                                style={{
                                  backgroundColor: task.completed_at
                                    ? 'var(--primary)'
                                    : 'var(--border)',
                                  color: task.completed_at ? 'white' : 'var(--text-secondary)',
                                  cursor: !canWriteList(list) ? 'default' : 'pointer',
                                  opacity: !canWriteList(list) ? 0.5 : 1
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (canWriteList(list)) {
                                    toggleTaskFromPreview(task.id, list.id);
                                  }
                                }}
                                title={!canWriteList(list) ? 'Read-only access' : 'Click to toggle completion'}
                              >
                                {task.completed_at ? '✓' : ''}
                              </div>
                              <span className="task-preview-name">{task.template_name}</span>
                              {task.time_slot && (
                                <span className="task-preview-time">
                                  • {task.time_slot}
                                </span>
                              )}
                            </div>
                          ))}
                          {totalTasks > userSettings.previewTaskCount && (
                            <p style={{ 
                              color: 'var(--text-secondary)',
                              fontSize: '0.8rem',
                              fontStyle: 'italic',
                              marginTop: '0.25rem'
                            }}>
                              +{totalTasks - userSettings.previewTaskCount} more tasks...
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              }}
            />
          )}
        </div>
      </div>

      {showAddList && (
        <AddListModal 
          onClose={() => setShowAddList(false)}
          onSave={(newList) => {
            setLists([...lists, newList]);
            setShowAddList(false);
            loadTaskPreview(newList.id);
          }}
          apiCall={apiCall}
        />
      )}

      {showAddTask && selectedList && (
        <AddTaskModal 
          listId={selectedList.id}
          onClose={() => setShowAddTask(false)}
          onSave={() => {
            loadTaskPreview(selectedList.id);
            loadLists();
            setShowAddTask(false);
          }}
          apiCall={apiCall}
        />
      )}

      {selectedList && selectedList.list_type === 'board' ? (
        <BoardView
          list={selectedList}
          onClose={() => { setSelectedList(null); setLinkedCardId(null); }}
          apiCall={apiCall}
          user={user}
          initialCardId={linkedCardId}
          onListUpdated={applyListUpdate}
          onListDeleted={removeList}
          onInitialCardMissing={() => {
            setCardLinkError('Card #' + linkedCardId + " doesn't exist, or this account can't see it.");
            setLinkedCardId(null);
          }}
        />
      ) : selectedList && (
        <TaskListModal
          list={selectedList}
          onClose={() => setSelectedList(null)}
          apiCall={apiCall}
          user={user}
          onTasksUpdated={() => {
            loadLists();
            loadTaskPreview(selectedList.id);
          }}
        />
      )}

      {showSettings && (
        <UserSettings
          onClose={() => setShowSettings(false)}
          apiCall={apiCall}
          userSettings={userSettings}
          setUserSettings={setUserSettings}
          onSettingsUpdate={() => {
            loadLists();
          }}
        />
      )}

      {showLabelManager && (
        <LabelManager
          apiCall={apiCall}
          onClose={() => setShowLabelManager(false)}
        />
      )}

      <Footer />
    </div>
  );
}

export default AuthenticatedApp;